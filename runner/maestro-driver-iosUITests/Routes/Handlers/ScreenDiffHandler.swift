import Foundation
import XCTest
import CryptoKit
import UIKit
import CoreGraphics
import FlyingFox
import os

@MainActor
struct IsScreenStaticHandler: HTTPHandler {
    private let logger = Logger(
        subsystem: Bundle.main.bundleIdentifier!,
        category: String(describing: Self.self)
    )
    
    func handleRequest(_ request: FlyingFox.HTTPRequest) async throws -> FlyingFox.HTTPResponse {
        do {
            // ?ignoreTop=0.08 leaves the top 8% of the screen out of the comparison.
            // The status bar and the Dynamic Island keep moving while nothing else
            // does (a call's waveform, a timer, music), and with them counted the
            // screen never tests as still.
            let ignoreTop = min(max(Double(request.query["ignoreTop"] ?? "") ?? 0, 0), 0.5)
            let screenshot1 = XCUIScreen.main.screenshot()
            let screenshot2 = XCUIScreen.main.screenshot()

            let isScreenStatic: Bool
            if ignoreTop > 0,
               let below1 = Self.pixels(of: screenshot1.image, belowTop: ignoreTop),
               let below2 = Self.pixels(of: screenshot2.image, belowTop: ignoreTop) {
                isScreenStatic = below1 == below2
            } else {
                let hash1 = SHA256.hash(data: screenshot1.pngRepresentation)
                let hash2 = SHA256.hash(data: screenshot2.pngRepresentation)
                isScreenStatic = hash1 == hash2
            }
            
            let response = ["isScreenStatic" : isScreenStatic]
            
            let responseData = try JSONSerialization.data(
                withJSONObject: response,
                options: .prettyPrinted
            )
            return HTTPResponse(statusCode: .ok, body: responseData)
        } catch let error {
            return AppError(message: "Detecting screen static request failed. Error \(error.localizedDescription)").httpResponse
        }
    }

    /// The image's pixels with the top `fraction` of its rows left out, as RGBX bytes.
    static func pixels(of image: UIImage, belowTop fraction: Double) -> Data? {
        guard let cg = image.cgImage else { return nil }
        let skipped = Int((Double(cg.height) * fraction).rounded())
        let rows = cg.height - skipped
        guard rows > 0,
              let context = CGContext(
                data: nil, width: cg.width, height: rows, bitsPerComponent: 8, bytesPerRow: cg.width * 4,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
              ) else { return nil }
        // A bitmap context's origin is its bottom-left corner: drawn at full size
        // from there, the image's top rows fall outside it.
        context.draw(cg, in: CGRect(x: 0, y: 0, width: cg.width, height: cg.height))
        guard let bytes = context.data else { return nil }
        return Data(bytes: bytes, count: cg.width * 4 * rows)
    }
}
