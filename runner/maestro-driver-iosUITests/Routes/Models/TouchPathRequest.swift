import Foundation

/// One finger's path across the screen, in points, with a time for each place.
///
///     { "points": [ { "x": 196, "y": 700, "at": 0 },
///                   { "x": 196, "y": 120, "at": 0.25 },
///                   { "x": 196, "y": 112, "at": 0.45 } ],
///       "liftAt": 0.45 }
///
/// The finger goes down at the first point at its time, is at each later point
/// at that point's time, and lifts at `liftAt`. A swipe is two points. A scroll
/// that stops where the finger stops is a fast leg and then a slow one: a list
/// glides on by the speed the finger had as it left the glass.
struct TouchPathRequest: Decodable {
    struct Point: Decodable {
        let x: Double
        let y: Double
        let at: TimeInterval
    }

    static let maxPoints = 64
    static let maxSeconds: TimeInterval = 10

    let points: [Point]
    let liftAt: TimeInterval

    /// Why this path cannot be performed, or nil when it can.
    func problem() -> String? {
        if points.count < 2 { return "a touch path needs at least two points" }
        if points.count > Self.maxPoints { return "a touch path takes at most \(Self.maxPoints) points" }
        if points[0].at < 0 { return "the first point's time can not be negative" }
        for (before, after) in zip(points, points.dropFirst()) where after.at <= before.at {
            return "each point's time must be later than the one before it"
        }
        if liftAt < points[points.count - 1].at { return "liftAt can not be earlier than the last point" }
        if liftAt > Self.maxSeconds { return "a touch path lasts at most \(Int(Self.maxSeconds)) seconds" }
        if points.contains(where: { !$0.x.isFinite || !$0.y.isFinite || $0.x < 0 || $0.y < 0 }) { return "a point is off the screen" }
        return nil
    }
}
