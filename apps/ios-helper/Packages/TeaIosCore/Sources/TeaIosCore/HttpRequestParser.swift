import Foundation

/// Parsed HTTP/1.1 request passed to the iOS helper router.
public struct HttpRequest: Equatable, Sendable {
    public let method: String
    public let path: String
    public let queryItems: [String: String]
    public let headers: [String: String]
    public let body: Data

    public init(
        method: String,
        path: String,
        queryItems: [String: String] = [:],
        headers: [String: String] = [:],
        body: Data = Data()
    ) {
        self.method = method
        self.path = path
        self.queryItems = queryItems
        self.headers = headers
        self.body = body
    }

    public func header(_ name: String) -> String? {
        headers[name.lowercased()]
    }

    public func query(_ name: String) -> String? {
        queryItems[name]
    }
}

/// Incremental parsing result for buffered HTTP/1.1 request bytes.
public enum HttpParseOutcome: Equatable, Sendable {
    case incomplete
    case invalid(String)
    case parsed(HttpRequest)
}

/// Pure-Foundation HTTP/1.1 request parser supporting Content-Length and chunked transfer encoding.
public enum HttpRequestParser {
    public static let defaultMaxHeaderBytes = 64 * 1024
    public static let defaultMaxBodyBytes = 4 * 1024 * 1024

    public static func parse(
        _ buffer: Data,
        maxHeaderBytes: Int = defaultMaxHeaderBytes,
        maxBodyBytes: Int = defaultMaxBodyBytes
    ) -> HttpParseOutcome {
        let safeMaxHeaderBytes = max(0, maxHeaderBytes)
        let safeMaxBodyBytes = max(0, maxBodyBytes)
        let delimiterCRLF = Data([0x0D, 0x0A, 0x0D, 0x0A])
        let delimiterLF = Data([0x0A, 0x0A])

        let crlfRange = buffer.range(of: delimiterCRLF)
        let lfRange = buffer.range(of: delimiterLF)

        let headerEndRange: Range<Data.Index>
        let lineBreak: String
        switch (crlfRange, lfRange) {
        case let (crlf?, lf?):
            if lf.lowerBound < crlf.lowerBound {
                headerEndRange = lf
                lineBreak = "\n"
            } else {
                headerEndRange = crlf
                lineBreak = "\r\n"
            }
        case let (crlf?, nil):
            headerEndRange = crlf
            lineBreak = "\r\n"
        case let (nil, lf?):
            headerEndRange = lf
            lineBreak = "\n"
        case (nil, nil):
            if buffer.count > safeMaxHeaderBytes {
                return .invalid("HTTP header section too large.")
            }
            return .incomplete
        }

        if buffer.distance(from: buffer.startIndex, to: headerEndRange.lowerBound) > safeMaxHeaderBytes {
            return .invalid("HTTP header section too large.")
        }

        let headerData = buffer[buffer.startIndex..<headerEndRange.lowerBound]
        guard let headerText = String(data: headerData, encoding: .utf8) else {
            return .invalid("HTTP headers are not valid UTF-8.")
        }

        let lines = headerText.components(separatedBy: lineBreak)
        guard let requestLine = lines.first, !requestLine.isEmpty else {
            return .invalid("Empty HTTP request line.")
        }

        let requestParts = requestLine.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: false)
        guard requestParts.count >= 2 else {
            return .invalid("Malformed HTTP request line.")
        }
        let method = String(requestParts[0]).uppercased()
        let rawTarget = String(requestParts[1])
        guard !method.isEmpty, rawTarget.hasPrefix("/") else {
            return .invalid("Unsupported HTTP request target.")
        }

        var headers: [String: String] = [:]
        for line in lines.dropFirst() where !line.isEmpty {
            guard let colonIdx = line.firstIndex(of: ":") else {
                return .invalid("Malformed HTTP header line.")
            }
            let name = String(line[..<colonIdx]).trimmingCharacters(in: .whitespaces).lowercased()
            let value = String(line[line.index(after: colonIdx)...]).trimmingCharacters(in: .whitespaces)
            if !name.isEmpty {
                headers[name] = value
            }
        }

        let bodyStart = headerEndRange.upperBound
        let bodySlice = buffer[bodyStart...]
        let bodyData: Data

        if let transferEncoding = headers["transfer-encoding"]?.lowercased(),
           transferEncoding.contains("chunked")
        {
            switch decodeChunkedBody(Data(bodySlice), maxBodyBytes: safeMaxBodyBytes) {
            case .incomplete:
                return .incomplete
            case .invalid(let msg):
                return .invalid(msg)
            case .decoded(let data):
                bodyData = data
            }
        } else {
            let contentLength: Int
            if let rawLength = headers["content-length"] {
                guard let parsedLen = Int(rawLength), parsedLen >= 0 else {
                    return .invalid("Invalid Content-Length header.")
                }
                if parsedLen > safeMaxBodyBytes {
                    return .invalid("Request body exceeds maximum allowed size.")
                }
                contentLength = parsedLen
            } else {
                contentLength = 0
            }

            if bodySlice.count < contentLength {
                return .incomplete
            }
            bodyData = Data(bodySlice.prefix(contentLength))
        }

        let (path, queryItems) = parseTarget(rawTarget)
        return .parsed(
            HttpRequest(
                method: method,
                path: path,
                queryItems: queryItems,
                headers: headers,
                body: bodyData
            )
        )
    }

    private static func parseTarget(_ rawTarget: String) -> (path: String, query: [String: String]) {
        guard let components = URLComponents(string: rawTarget) else {
            let parts = rawTarget.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
            return (String(parts[0]), [:])
        }
        let path = components.path.isEmpty ? "/" : components.path
        var query: [String: String] = [:]
        for item in components.queryItems ?? [] {
            query[item.name] = item.value ?? ""
        }
        return (path, query)
    }

    private enum ChunkedOutcome {
        case incomplete
        case invalid(String)
        case decoded(Data)
    }

    private static func decodeChunkedBody(_ raw: Data, maxBodyBytes: Int) -> ChunkedOutcome {
        var offset = raw.startIndex
        var out = Data()
        let crlf = Data([0x0D, 0x0A])

        while true {
            guard let lineEnd = raw[offset...].range(of: crlf) else {
                return .incomplete
            }
            guard let sizeLine = String(data: raw[offset..<lineEnd.lowerBound], encoding: .ascii) else {
                return .invalid("Invalid chunked transfer size.")
            }
            let hexPart = sizeLine.split(separator: ";", maxSplits: 1).first.map(String.init) ?? ""
            let trimmedHex = hexPart.trimmingCharacters(in: .whitespaces)
            guard !trimmedHex.isEmpty,
                  let chunkSize = Int(trimmedHex, radix: 16),
                  chunkSize >= 0
            else {
                return .invalid("Invalid chunked transfer hex size.")
            }
            offset = lineEnd.upperBound
            if chunkSize == 0 {
                let remaining = raw.distance(from: offset, to: raw.endIndex)
                guard remaining >= 2 else {
                    return .incomplete
                }
                let crlfEnd = raw.index(offset, offsetBy: 2)
                guard raw[offset..<crlfEnd] == crlf else {
                    return .invalid("Malformed chunked body terminator.")
                }
                return .decoded(out)
            }
            if out.count > maxBodyBytes || chunkSize > maxBodyBytes - out.count {
                return .invalid("Chunked request body exceeds maximum allowed size.")
            }
            let remaining = raw.distance(from: offset, to: raw.endIndex)
            guard remaining >= 2 && chunkSize <= remaining - 2 else {
                return .incomplete
            }
            let chunkEnd = raw.index(offset, offsetBy: chunkSize)
            out.append(raw[offset..<chunkEnd])
            let crlfStart = chunkEnd
            let crlfEnd = raw.index(crlfStart, offsetBy: 2)
            guard raw[crlfStart..<crlfEnd] == crlf else {
                return .invalid("Malformed chunked body terminator.")
            }
            offset = crlfEnd
        }
    }
}
