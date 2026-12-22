// mcp.mjs — MCP JSON-RPC framing over streamable HTTP, hand-rolled and pure.
//
// Why not the official SDK: this server has no dependencies at all, on purpose
// (nothing to install on the host, nothing to audit). A STATELESS streamable-HTTP
// MCP server is small enough to be exactly right: every request is a
// self-contained JSON-RPC POST answered with a JSON body — no sessions, no SSE
// stream to keep alive, nothing to resume after a restart.
//
// Statelessness is not just convenience here: the run state that DOES need to
// outlive a request lives in src/runs.mjs behind a run_id the model
// carries, so the transport genuinely has nothing to remember.
//
// Deliberately NOT implemented, with reasons:
//   • SSE / server→client requests — the clients we target do not support
//     server-initiated elicitation anyway (anthropics/claude-ai-mcp#153), and
//     questions for the user go through the model by design.
//   • JSON-RPC batching — removed from the protocol in 2025-06-18.
//   • resources / prompts — we advertise only `tools`, so a conformant client
//     never asks.

import { releaseOf } from './version.mjs';

/** The tool list exactly as an assistant receives it from tools/list. */
export function servedTools(definitions) {
  return definitions.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: t.annotations,
  }));
}

/** Newest first. We echo the client's version when we know it, which is what
 *  keeps an older client working against a newer server.
 *
 *  2026-07-28 is deliberately NOT listed: that revision replaces the
 *  initialize handshake with a mandatory `server/discover` call, which this
 *  server does not implement. Claude tries `server/discover` first, gets
 *  "method not found", and falls back to `initialize` (seen in the server log),
 *  so claiming the newer revision would only promise behaviour we lack. */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

export const JSONRPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
};

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message, data) => ({
  jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) },
});

/**
 * @param {object} deps
 * @param {object} deps.api        createToolApi(...) result
 * @param {object} [deps.serverInfo]
 */
export function createMcpHandler({ api, serverInfo = { name: 'phone-control', title: 'Phone Control', version: releaseOf() || '0.0.0' }, cancelReason = 'cancelled-by-chat' }) {
  // Tool calls being answered right now, by who asked and the JSON-RPC id they
  // gave. This is the one thing kept between requests: notifications/cancelled
  // names a request id and nothing else, and it arrives as a request of its own.
  const inFlight = new Map();
  const keyOf = (caller, id) => `${caller?.uid}\u0000${typeof id}:${id}`;

  /**
   * @param {object} msg     a parsed JSON-RPC message
   * @param {{uid: string, email?: string}} caller
   * @returns {Promise<object|null>} response, or null for a notification
   */
  async function handleOne(msg, caller) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return rpcError(msg?.id ?? null, JSONRPC_ERRORS.invalidRequest, 'not a JSON-RPC 2.0 request');
    }
    const isNotification = msg.id === undefined || msg.id === null;
    const { method, params = {} } = msg;

    switch (method) {
      case 'initialize': {
        const asked = params.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(asked)
          ? asked
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        return rpcResult(msg.id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo,
          instructions: api.instructions,
        });
      }

      // Notifications carry no id and MUST NOT be answered.
      case 'notifications/initialized':
        return null;

      // "I no longer want the answer to request N": what a chat sends when the
      // person presses Stop. The call, if it is still waiting, is ended; and the
      // tools are told, because a phone task that this chat started must stop
      // too (the chat itself will not call stop_run: it has been stopped).
      case 'notifications/cancelled': {
        const requestId = params?.requestId;
        const hit = requestId === undefined || requestId === null ? null : inFlight.get(keyOf(caller, requestId));
        if (hit) hit.controller.abort(cancelReason);
        try {
          api.chatCancelled?.(caller, {
            requestId: requestId ?? null,
            reason: typeof params?.reason === 'string' ? params.reason.slice(0, 200) : null,
            matched: hit ? hit.tool : null,
          });
        } catch { /* a notification is never answered, whatever happens */ }
        return null;
      }

      case 'ping':
        return isNotification ? null : rpcResult(msg.id, {});

      case 'tools/list':
        return rpcResult(msg.id, {
          tools: servedTools(api.definitions),
        });

      case 'tools/call': {
        const name = params?.name;
        if (typeof name !== 'string' || !api.has(name)) {
          return rpcError(msg.id, JSONRPC_ERRORS.invalidParams, `unknown tool: ${name}`);
        }
        // The call ends early when the connection goes away (the caller's own
        // signal) or when the chat cancels it by id (above).
        const controller = new AbortController();
        const outer = caller?.signal;
        const onOuter = () => controller.abort(outer.reason);
        if (outer?.aborted) onOuter(); else outer?.addEventListener?.('abort', onOuter, { once: true });
        const key = isNotification ? null : keyOf(caller, msg.id);
        const entry = { controller, tool: name };
        if (key) inFlight.set(key, entry);
        let result;
        try {
          result = await api.call(name, params.arguments || {}, {
            ...caller, signal: controller.signal,
            // For the record: which request this was (a later notifications/cancelled
            // names it), and whether the client asked to be sent progress.
            rpcId: isNotification ? null : msg.id,
            progressToken: params?._meta?.progressToken !== undefined && params?._meta?.progressToken !== null,
          });
        } catch (e) {
          if (key && inFlight.get(key) === entry) inFlight.delete(key);
          outer?.removeEventListener?.('abort', onOuter);
          // A tool that throws is a TOOL error, not a protocol error: the model
          // should see it and adapt, not have the connection reported broken.
          return rpcResult(msg.id, {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'tool_failed', message: String(e?.message || e).slice(0, 300) }) }],
            isError: true,
          });
        }
        if (key && inFlight.get(key) === entry) inFlight.delete(key);
        outer?.removeEventListener?.('abort', onOuter);
        // Text-only on purpose: `structuredContent` is only safe to send
        // alongside a declared outputSchema, and every client handles a JSON
        // string in a text block.
        return rpcResult(msg.id, {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          isError: result?.ok === false,
        });
      }

      default:
        return isNotification ? null : rpcError(msg.id, JSONRPC_ERRORS.methodNotFound, `unknown method: ${method}`);
    }
  }

  return {
    handleOne,
    /**
     * Entry point for a POST body (already parsed). Accepts a single message;
     * an array is handled element-wise for tolerance, though batching is no
     * longer part of the protocol.
     */
    async handle(payload, caller) {
      if (Array.isArray(payload)) {
        const out = [];
        for (const m of payload) {
          const r = await handleOne(m, caller);
          if (r) out.push(r);
        }
        return out.length ? out : null;
      }
      return handleOne(payload, caller);
    },
  };
}
