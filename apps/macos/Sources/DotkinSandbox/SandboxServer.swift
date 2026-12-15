import Foundation
import NIOCore
import NIOHTTP1
import NIOPosix
import OSLog

/// Where the engine reaches the sandbox host. The engine gets these as DOTKIN_SANDBOX_URL and
/// DOTKIN_SANDBOX_TOKEN.
public struct SandboxEndpoint: Sendable {
    public let url: String
    public let token: String
}

/// Serves the sandbox host API on loopback, one request per connection. NIO is already linked for
/// Containerization, and its HTTP/1 parser is safer than a hand-written one on a port that any
/// local process can reach.
public enum SandboxServer {
    private typealias Connection = NIOAsyncChannel<HTTPServerRequestPart, HTTPServerResponsePart>
    private typealias Outbound = NIOAsyncChannelOutboundWriter<HTTPServerResponsePart>
    private static let maxBodyBytes = 1 << 20
    private static let logger = Logger(subsystem: "app.dotkin.mac", category: "sandbox")

    private enum Reply {
        case json(Int, Data)
        case stream(AsyncThrowingStream<ExecEvent, Error>)
    }

    /// Listens on 127.0.0.1 at a random port, with a fresh token, until the app exits.
    public static func start(host: SandboxHost) async throws -> SandboxEndpoint {
        // The system random generator is cryptographically secure on Apple platforms.
        let token = (0..<32).map { _ in String(format: "%02x", UInt8.random(in: .min ... .max)) }.joined()
        let server = try await ServerBootstrap(group: MultiThreadedEventLoopGroup.singleton)
            .bind(host: "127.0.0.1", port: 0) { channel in
                channel.eventLoop.makeCompletedFuture {
                    try channel.pipeline.syncOperations.configureHTTPServerPipeline(
                        withPipeliningAssistance: false)
                    return try Connection(wrappingChannelSynchronously: channel)
                }
            }
        guard let port = server.channel.localAddress?.port else { throw ChannelError.unknownLocalAddress }
        Task {
            do {
                try await server.executeThenClose { connections in
                    try await withThrowingDiscardingTaskGroup { group in
                        for try await connection in connections {
                            group.addTask { await serve(connection, host: host, port: port, token: token) }
                        }
                    }
                }
            } catch {
                logger.error("sandbox API stopped: \(error.localizedDescription, privacy: .public)")
            }
        }
        logger.info("sandbox API listening on port \(port)")
        return SandboxEndpoint(url: "http://127.0.0.1:\(port)", token: token)
    }

    private static func serve(_ connection: Connection, host: SandboxHost, port: Int, token: String) async {
        do {
            try await connection.executeThenClose { inbound, outbound in
                var head: HTTPRequestHead?
                var body = Data()
                reading: for try await part in inbound {
                    switch part {
                    case .head(let requestHead): head = requestHead
                    case .body(let buffer): body.append(contentsOf: buffer.readableBytesView)
                    case .end: break reading
                    }
                    if body.count > maxBodyBytes {
                        try await write(.json(413, jsonError("The request body is too large.")), to: outbound)
                        return
                    }
                }
                guard let head else { return }
                let reply = await respond(to: head, body: body, host: host, port: port, token: token)
                if case .stream = reply {
                    // A client that hangs up must stop the process, even one that prints nothing.
                    let streaming = Task { try await write(reply, to: outbound) }
                    connection.channel.closeFuture.whenComplete { _ in streaming.cancel() }
                    try await streaming.value
                } else {
                    try await write(reply, to: outbound)
                }
            }
        } catch {
            logger.debug("sandbox API connection ended: \(error.localizedDescription, privacy: .public)")
        }
    }

    private static func respond(
        to head: HTTPRequestHead, body: Data, host: SandboxHost, port: Int, token: String
    ) async -> Reply {
        do {
            try checkCaller(
                host: head.headers.first(name: "host"),
                authorization: head.headers.first(name: "authorization"),
                port: port, token: token)
            switch try SandboxRoute.match(method: head.method.rawValue, path: head.uri) {
            case .health:
                let (ready, detail) = await host.health()
                return .json(200, try JSONEncoder().encode(Health(ready: ready, detail: detail)))
            case .get(let id):
                return .json(200, stateBody(try await host.state(of: id)))
            case .put(let id):
                try await host.start(id, try decodeBody(StartRequest.self, from: body).validated())
                return .json(200, stateBody(.running))
            case .pause(let id):
                return .json(200, stateBody(try await host.pause(id)))
            case .delete(let id):
                try await host.delete(id)
                return .json(204, Data())
            case .exec(let id):
                return .stream(
                    try await host.exec(id, try decodeBody(ExecRequest.self, from: body).validated()))
            }
        } catch let error as APIError {
            return .json(error.status, jsonError(error.message))
        } catch let error as SandboxError {
            let status =
                switch error {
                case .notFound: 404
                case .conflict: 409
                case .notReady: 503
                }
            return .json(status, jsonError(error.localizedDescription))
        } catch {
            logger.error("sandbox API call failed: \(error.localizedDescription, privacy: .public)")
            return .json(500, jsonError(error.localizedDescription))
        }
    }

    private static func write(_ reply: Reply, to outbound: Outbound) async throws {
        var headers: HTTPHeaders = ["connection": "close"]
        switch reply {
        case .json(let status, let data):
            if !data.isEmpty { headers.add(name: "content-type", value: "application/json") }
            headers.add(name: "content-length", value: String(data.count))
            try await outbound.write(
                .head(.init(version: .http1_1, status: .init(statusCode: status), headers: headers)))
            if !data.isEmpty { try await outbound.write(.body(.byteBuffer(ByteBuffer(bytes: data)))) }
        case .stream(let events):
            headers.add(name: "content-type", value: "application/x-ndjson")
            try await outbound.write(.head(.init(version: .http1_1, status: .ok, headers: headers)))
            do {
                for try await event in events {
                    try await outbound.write(.body(.byteBuffer(ByteBuffer(string: ndjsonLine(event)))))
                }
            } catch {
                // Too late for a status code: report it as the last line, in place of an exit code.
                var line = jsonError(error.localizedDescription)
                line.append(UInt8(ascii: "\n"))
                try await outbound.write(.body(.byteBuffer(ByteBuffer(bytes: line))))
            }
        }
        try await outbound.write(.end(nil))
    }

    private struct Health: Encodable {
        let ready: Bool
        let detail: String?
    }

    private static func stateBody(_ state: SandboxState) -> Data {
        Data("{\"state\":\"\(state.rawValue)\"}".utf8)
    }
}
