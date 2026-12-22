import Foundation

struct DeviceInfoResponse: Codable {
    let widthPoints: Int
    let heightPoints: Int
    let widthPixels: Int
    let heightPixels: Int
    /// What this build of the runner can do beyond the routes every build has,
    /// so a caller never has to guess from a version number:
    /// - touchPath: the /touchPath route (a finger's path with a time for each place)
    /// - staticIgnoreTop: /isScreenStatic takes `?ignoreTop=<fraction>`
    var features: [String] = DeviceInfoResponse.runnerFeatures

    static let runnerFeatures = ["touchPath", "staticIgnoreTop"]
}
