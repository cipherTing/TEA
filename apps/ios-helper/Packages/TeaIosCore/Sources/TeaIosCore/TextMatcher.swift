import Foundation

/// Pre-compiled case-insensitive text matcher for transient events.
public struct TextMatcher: Sendable {
    private let lowered: String?
    private let mode: MatchMode
    private let regex: NSRegularExpression?

    public init(raw: String?, mode: MatchMode, field: String, required: Bool = false) throws {
        self.mode = mode
        if let raw, !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            self.lowered = trimmed.lowercased()
            if mode == .regex {
                do {
                    self.regex = try NSRegularExpression(
                        pattern: trimmed,
                        options: [.caseInsensitive, .dotMatchesLineSeparators]
                    )
                } catch {
                    throw HelperCommandError(
                        code: .invalidSelector,
                        message: "\(field)=\"\(trimmed)\" is not a valid regular expression: \(error.localizedDescription)"
                    )
                }
            } else {
                self.regex = nil
            }
        } else if required {
            throw HelperCommandError(code: .invalidSelector, message: "\(field) must be a non-empty string.")
        } else {
            self.lowered = nil
            self.regex = nil
        }
    }

    public func matches(_ actual: String?) -> Bool {
        guard let lowered else { return true }
        guard let actual else { return false }
        let value = actual.trimmingCharacters(in: .whitespacesAndNewlines)
        switch mode {
        case .exact:
            return value.lowercased() == lowered
        case .contains:
            return value.lowercased().contains(lowered)
        case .regex:
            guard let regex else { return false }
            let range = NSRange(value.startIndex..<value.endIndex, in: value)
            return regex.firstMatch(in: value, options: [], range: range) != nil
        }
    }
}
