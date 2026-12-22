import FlyingFox
import XCTest
import os

@MainActor
struct TouchPathHandler: HTTPHandler {
    private let logger = Logger(
        subsystem: Bundle.main.bundleIdentifier!,
        category: String(describing: Self.self)
    )

    func handleRequest(_ request: FlyingFox.HTTPRequest) async throws -> FlyingFox.HTTPResponse {
        guard let requestBody = try? await JSONDecoder().decode(TouchPathRequest.self, from: request.bodyData) else {
            return AppError(type: .precondition, message: "incorrect request body provided for touch path request").httpResponse
        }
        if let problem = requestBody.problem() {
            return AppError(type: .precondition, message: problem).httpResponse
        }

        let (width, height) = ScreenSizeHelper.physicalScreenSize()
        let places = requestBody.points.map { point in
            (
                point: ScreenSizeHelper.orientationAwarePoint(width: width, height: height, point: CGPoint(x: point.x, y: point.y)),
                at: point.at
            )
        }
        let description = "Touch path of \(places.count) points over \(requestBody.liftAt) s"
        logger.info("\(description)")

        do {
            let eventTarget = EventTarget()
            try await eventTarget.dispatchEvent(description: description) {
                EventRecord(orientation: .portrait).addTouchPath(places, liftAt: requestBody.liftAt)
            }
            return HTTPResponse(statusCode: .ok)
        } catch let error {
            return AppError(message: "Touch path request failure. Error: \(error.localizedDescription)").httpResponse
        }
    }
}
