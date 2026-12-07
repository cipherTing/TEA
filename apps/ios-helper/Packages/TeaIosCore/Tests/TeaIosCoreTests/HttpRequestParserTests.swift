import XCTest
@testable import TeaIosCore

final class HttpRequestParserTests: XCTestCase {
    func testParsesCrlfGetRequestWithQueryAndHeaders() {
        let raw = Data(
            "get /tree?system=1&token=abc%20123&empty= HTTP/1.1\r\nHost: 127.0.0.1:18889\r\nX-Tea-Token: secret:val\r\n\r\n".utf8
        )
        let outcome = HttpRequestParser.parse(raw)
        guard case .parsed(let req) = outcome else {
            return XCTFail("Expected parsed request, got \(outcome)")
        }
        XCTAssertEqual(req.method, "GET")
        XCTAssertEqual(req.path, "/tree")
        XCTAssertEqual(req.query("system"), "1")
        XCTAssertEqual(req.query("token"), "abc 123")
        XCTAssertEqual(req.query("empty"), "")
        XCTAssertEqual(req.header("X-Tea-Token"), "secret:val")
        XCTAssertEqual(req.header("x-tea-token"), "secret:val")
        XCTAssertEqual(req.header("host"), "127.0.0.1:18889")
        XCTAssertTrue(req.body.isEmpty)
    }

    func testParsesCrlfPostRequestWithContentLengthBody() {
        let body = #"{"text":"hello"}"#
        let raw = Data(
            "POST /text HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)TRAILING".utf8
        )
        let outcome = HttpRequestParser.parse(raw)
        guard case .parsed(let req) = outcome else {
            return XCTFail("Expected parsed request, got \(outcome)")
        }
        XCTAssertEqual(req.method, "POST")
        XCTAssertEqual(req.path, "/text")
        XCTAssertEqual(String(data: req.body, encoding: .utf8), body)
    }

    func testLfHeaderWithCrlfCrlfInsideBodySplitsAtEarliestDelimiter() {
        let body = "line1\r\n\r\nline2"
        let raw = Data(
            "POST /text HTTP/1.1\nHost: localhost\nContent-Length: \(body.utf8.count)\n\n\(body)".utf8
        )
        let outcome = HttpRequestParser.parse(raw)
        guard case .parsed(let req) = outcome else {
            return XCTFail("Expected parsed request using earliest LF delimiter, got \(outcome)")
        }
        XCTAssertEqual(req.method, "POST")
        XCTAssertEqual(req.path, "/text")
        XCTAssertEqual(req.header("host"), "localhost")
        XCTAssertEqual(String(data: req.body, encoding: .utf8), body)
    }

    func testCrlfHeaderWithLfLfInsideBodySplitsAtEarliestDelimiter() {
        let body = "para1\n\npara2"
        let raw = Data(
            "POST /text HTTP/1.1\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)".utf8
        )
        let outcome = HttpRequestParser.parse(raw)
        guard case .parsed(let req) = outcome else {
            return XCTFail("Expected parsed request using earliest CRLF delimiter, got \(outcome)")
        }
        XCTAssertEqual(String(data: req.body, encoding: .utf8), body)
    }

    func testParsesChunkedTransferEncodingWithExtensions() {
        let raw = Data(
            (
                "POST /find_elements HTTP/1.1\r\n" +
                "Transfer-Encoding: chunked\r\n" +
                "\r\n" +
                "5;ext=1\r\nhello\r\n" +
                "6\r\n world\r\n" +
                "0\r\n\r\n"
            ).utf8
        )
        let outcome = HttpRequestParser.parse(raw)
        guard case .parsed(let req) = outcome else {
            return XCTFail("Expected parsed chunked request, got \(outcome)")
        }
        XCTAssertEqual(req.method, "POST")
        XCTAssertEqual(req.path, "/find_elements")
        XCTAssertEqual(String(data: req.body, encoding: .utf8), "hello world")
    }

    func testChunkedFinalZeroChunkRequiresValidTrailingCrlf() {
        // Missing final CRLF after 0\r\n -> incomplete
        let incompleteFinal = Data(
            "POST /text HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n".utf8
        )
        XCTAssertEqual(HttpRequestParser.parse(incompleteFinal), .incomplete)

        let partialFinal = Data(
            "POST /text HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r".utf8
        )
        XCTAssertEqual(HttpRequestParser.parse(partialFinal), .incomplete)

        // Malformed trailing bytes after 0\r\n -> invalid
        let badFinal = Data(
            "POST /text HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\nXX".utf8
        )
        guard case .invalid = HttpRequestParser.parse(badFinal) else {
            return XCTFail("Expected invalid for malformed final chunk terminator")
        }

        // Valid empty chunked body -> parsed empty Data
        let emptyValid = Data(
            "POST /text HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n".utf8
        )
        guard case .parsed(let req) = HttpRequestParser.parse(emptyValid) else {
            return XCTFail("Expected parsed empty chunked body")
        }
        XCTAssertTrue(req.body.isEmpty)
    }

    func testChunkedHugeHexOverflowDoesNotTrap() {
        // First chunk = Int.max (0x7fffffffffffffff)
        let firstChunkMax = Data(
            "POST /text HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n7fffffffffffffff\r\nabc\r\n0\r\n\r\n".utf8
        )
        guard case .invalid(let msg1) = HttpRequestParser.parse(firstChunkMax) else {
            return XCTFail("Expected invalid for Int.max chunk size")
        }
        XCTAssertTrue(msg1.contains("maximum allowed size"))

        // Second chunk = Int.max after already accumulating bytes (would overflow out.count + chunkSize)
        let secondChunkMax = Data(
            "POST /text HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n7fffffffffffffff\r\ndef\r\n0\r\n\r\n".utf8
        )
        guard case .invalid(let msg2) = HttpRequestParser.parse(secondChunkMax) else {
            return XCTFail("Expected invalid for second Int.max chunk size")
        }
        XCTAssertTrue(msg2.contains("maximum allowed size"))

        // Even with maxBodyBytes = Int.max, remaining check must not overflow chunkSize + 2
        XCTAssertEqual(
            HttpRequestParser.parse(firstChunkMax, maxBodyBytes: Int.max),
            .incomplete
        )

        // Hex larger than Int.max -> invalid hex size
        let beyondIntMax = Data(
            "POST /text HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\nffffffffffffffff\r\n".utf8
        )
        guard case .invalid = HttpRequestParser.parse(beyondIntMax) else {
            return XCTFail("Expected invalid for >Int.max chunk hex size")
        }
    }

    func testOversizedHeadersAndBodyAreRejected() {
        // Unterminated oversized header
        let hugeIncompleteHeader = Data(("GET /ping HTTP/1.1\r\nX-Pad: " + String(repeating: "a", count: 128)).utf8)
        guard case .invalid(let hMsg1) = HttpRequestParser.parse(hugeIncompleteHeader, maxHeaderBytes: 64) else {
            return XCTFail("Expected invalid for oversized unterminated header")
        }
        XCTAssertTrue(hMsg1.contains("header"))

        // Terminated oversized header
        let hugeTerminatedHeader = Data(("GET /ping HTTP/1.1\r\nX-Pad: " + String(repeating: "a", count: 128) + "\r\n\r\n").utf8)
        guard case .invalid(let hMsg2) = HttpRequestParser.parse(hugeTerminatedHeader, maxHeaderBytes: 64) else {
            return XCTFail("Expected invalid for oversized terminated header")
        }
        XCTAssertTrue(hMsg2.contains("header"))

        // Content-Length exceeding maxBodyBytes
        let oversizedBody = Data("POST /text HTTP/1.1\r\nContent-Length: 100\r\n\r\n".utf8)
        guard case .invalid(let bMsg) = HttpRequestParser.parse(oversizedBody, maxBodyBytes: 64) else {
            return XCTFail("Expected invalid for oversized Content-Length")
        }
        XCTAssertTrue(bMsg.contains("maximum allowed size"))

        // Chunked total exceeding maxBodyBytes
        let oversizedChunked = Data(
            "POST /text HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nabcd\r\n4\r\nefgh\r\n0\r\n\r\n".utf8
        )
        guard case .invalid = HttpRequestParser.parse(oversizedChunked, maxBodyBytes: 6) else {
            return XCTFail("Expected invalid for oversized chunked body")
        }
    }

    func testIncompleteFramesAndMalformedInputs() {
        // Incomplete header
        XCTAssertEqual(HttpRequestParser.parse(Data("GET /ping HTTP/1.1\r\nHost: localhost".utf8)), .incomplete)

        // Incomplete Content-Length body
        XCTAssertEqual(
            HttpRequestParser.parse(Data("POST /text HTTP/1.1\r\nContent-Length: 10\r\n\r\n12345".utf8)),
            .incomplete
        )

        // Incomplete chunked payload
        XCTAssertEqual(
            HttpRequestParser.parse(Data("POST /text HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhel".utf8)),
            .incomplete
        )

        // Bad chunk payload terminator
        guard case .invalid = HttpRequestParser.parse(
            Data("POST /text HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabcXX0\r\n\r\n".utf8)
        ) else {
            return XCTFail("Expected invalid for bad chunk terminator")
        }

        // Malformed request line / non-slash target / malformed header / bad Content-Length
        for bad in [
            "ONLYONE\r\n\r\n",
            "GET http://example.com HTTP/1.1\r\n\r\n",
            "GET /ping HTTP/1.1\r\nMissingColon\r\n\r\n",
            "POST /text HTTP/1.1\r\nContent-Length: -5\r\n\r\n",
            "POST /text HTTP/1.1\r\nContent-Length: abc\r\n\r\n",
        ] {
            guard case .invalid = HttpRequestParser.parse(Data(bad.utf8)) else {
                return XCTFail("Expected invalid for malformed request: \(bad.debugDescription)")
            }
        }
    }
}
