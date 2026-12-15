import ContainerizationOCI
import Foundation

/// An error the API reports as `{"error": message}` with an HTTP status.
struct APIError: Error, Equatable {
    let status: Int
    let message: String
}

/// One call of the sandbox host API (docs/platform-tech-decisions.md, "Sandbox host API").
enum SandboxRoute: Equatable {
    case health
    case get(String)
    case put(String)
    case delete(String)
    case pause(String)
    case exec(String)

    static func match(method: String, path: String) throws(APIError) -> SandboxRoute {
        let notAllowed = APIError(status: 405, message: "Method not allowed.")
        let parts = path.prefix { $0 != "?" }.split(separator: "/", omittingEmptySubsequences: false)
        if parts == ["", "v1", "health"] {
            guard method == "GET" else { throw notAllowed }
            return .health
        }
        guard (4...5).contains(parts.count), parts[0...2] == ["", "v1", "sandboxes"] else {
            throw APIError(status: 404, message: "Not found.")
        }
        let action = parts.count == 5 ? parts[4] : nil
        guard action == nil || action == "pause" || action == "exec" else {
            throw APIError(status: 404, message: "Not found.")
        }
        let id = try sandboxID(String(parts[3]))
        switch (method, action) {
        case ("GET", nil): return .get(id)
        case ("PUT", nil): return .put(id)
        case ("DELETE", nil): return .delete(id)
        case ("POST", "pause"): return .pause(id)
        case ("POST", "exec"): return .exec(id)
        default: throw notAllowed
        }
    }

    /// Sandbox IDs are workspace ULIDs. Checking them also keeps them safe to use in file paths.
    private static func sandboxID(_ id: String) throws(APIError) -> String {
        let allowed = Set("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ".utf8)
        guard id.utf8.count == 26, id.utf8.allSatisfy(allowed.contains) else {
            throw APIError(status: 400, message: "The sandbox ID must be a ULID.")
        }
        return id
    }
}

/// Only the engine may call: the Host header must name this server, which defeats DNS rebinding
/// from a web page, and the bearer token must match.
func checkCaller(host: String?, authorization: String?, port: Int, token: String) throws(APIError) {
    guard let host, ["127.0.0.1:\(port)", "localhost:\(port)"].contains(host) else {
        throw APIError(status: 403, message: "Forbidden host.")
    }
    guard let authorization, constantTimeEqual(authorization, "Bearer \(token)") else {
        throw APIError(status: 401, message: "Unauthorized.")
    }
}

private func constantTimeEqual(_ left: String, _ right: String) -> Bool {
    let left = Array(left.utf8)
    let right = Array(right.utf8)
    guard left.count == right.count else { return false }
    return zip(left, right).reduce(0) { $0 | ($1.0 ^ $1.1) } == 0
}

struct StartRequest: Decodable {
    let image: String
    let workspacePath: String
    let cpus: Int
    let memoryMiB: Int

    func validated() throws(APIError) -> SandboxSpec {
        guard let reference = try? Reference.parse(image), reference.domain != nil else {
            throw APIError(status: 400, message: "The image must be a full OCI reference, registry included.")
        }
        reference.normalize()
        var isDirectory: ObjCBool = false
        guard workspacePath.hasPrefix("/"),
            FileManager.default.fileExists(atPath: workspacePath, isDirectory: &isDirectory),
            isDirectory.boolValue
        else {
            throw APIError(status: 400, message: "The workspace path must be an existing folder.")
        }
        guard (1...ProcessInfo.processInfo.activeProcessorCount).contains(cpus) else {
            throw APIError(status: 400, message: "cpus is out of range.")
        }
        guard memoryMiB >= 256, UInt64(memoryMiB) <= ProcessInfo.processInfo.physicalMemory >> 20 else {
            throw APIError(status: 400, message: "memoryMiB is out of range.")
        }
        return SandboxSpec(
            image: reference.description, workspace: URL(filePath: workspacePath), cpus: cpus,
            memoryMiB: UInt64(memoryMiB))
    }
}

struct ExecRequest: Decodable {
    let argv: [String]
    let cwd: String?
    let env: [String: String]?

    func validated() throws(APIError) -> ExecCommand {
        guard !argv.isEmpty else { throw APIError(status: 400, message: "argv must not be empty.") }
        let cwd = cwd ?? "/workspace"
        guard cwd.hasPrefix("/") else {
            throw APIError(status: 400, message: "cwd must be an absolute path.")
        }
        let env = env ?? [:]
        guard env.keys.allSatisfy({ !$0.isEmpty && !$0.contains("=") }) else {
            throw APIError(status: 400, message: "env names must be non-empty and contain no '='.")
        }
        return ExecCommand(argv: argv, cwd: cwd, env: env)
    }
}

/// Decodes a JSON body, reporting a malformed one as a 400.
func decodeBody<Body: Decodable>(_ type: Body.Type, from data: Data) throws(APIError) -> Body {
    do {
        return try JSONDecoder().decode(type, from: data)
    } catch {
        throw APIError(status: 400, message: "The request body is not valid JSON for this call.")
    }
}

/// One NDJSON line of an exec response. Base64 needs no JSON escaping.
func ndjsonLine(_ event: ExecEvent) -> String {
    switch event {
    case .stdout(let data): "{\"stdout\":\"\(data.base64EncodedString())\"}\n"
    case .stderr(let data): "{\"stderr\":\"\(data.base64EncodedString())\"}\n"
    case .exit(let code): "{\"exitCode\":\(code)}\n"
    }
}

func jsonError(_ message: String) -> Data {
    // Encoding a dictionary of strings cannot fail.
    (try? JSONEncoder().encode(["error": message])) ?? Data()
}
