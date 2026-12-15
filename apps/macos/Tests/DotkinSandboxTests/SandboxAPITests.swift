import Foundation
import Testing

@testable import DotkinSandbox

private let id = "01KCJ5Z8Q3M4N5P6R7S8T9V0WX"

@Test func routesEveryCall() throws {
    #expect(try SandboxRoute.match(method: "GET", path: "/v1/health") == .health)
    #expect(try SandboxRoute.match(method: "GET", path: "/v1/sandboxes/\(id)") == .get(id))
    #expect(try SandboxRoute.match(method: "PUT", path: "/v1/sandboxes/\(id)?x=1") == .put(id))
    #expect(try SandboxRoute.match(method: "DELETE", path: "/v1/sandboxes/\(id)") == .delete(id))
    #expect(try SandboxRoute.match(method: "POST", path: "/v1/sandboxes/\(id)/pause") == .pause(id))
    #expect(try SandboxRoute.match(method: "POST", path: "/v1/sandboxes/\(id)/exec") == .exec(id))
}

@Test func rejectsUnknownPathsMethodsAndIDs() {
    func status(_ method: String, _ path: String) -> Int? {
        do {
            _ = try SandboxRoute.match(method: method, path: path)
            return nil
        } catch {
            return error.status
        }
    }
    #expect(status("GET", "/v1/nope") == 404)
    #expect(status("GET", "/v1/sandboxes/\(id)/stop") == 404)
    #expect(status("POST", "/v1/health") == 405)
    #expect(status("GET", "/v1/sandboxes/\(id)/exec") == 405)
    #expect(status("GET", "/v1/sandboxes/..%2F..%2Fetc") == 400)
    #expect(status("GET", "/v1/sandboxes/\(id.lowercased())") == 400)
}

@Test func onlyTheEngineMayCall() {
    let token = "secret"
    #expect(throws: Never.self) {
        try checkCaller(host: "127.0.0.1:4100", authorization: "Bearer secret", port: 4100, token: token)
    }
    #expect(throws: Never.self) {
        try checkCaller(host: "localhost:4100", authorization: "Bearer secret", port: 4100, token: token)
    }
    #expect(throws: APIError(status: 403, message: "Forbidden host.")) {
        try checkCaller(host: "evil.example:4100", authorization: "Bearer secret", port: 4100, token: token)
    }
    #expect(throws: APIError(status: 401, message: "Unauthorized.")) {
        try checkCaller(host: "127.0.0.1:4100", authorization: "Bearer wrong!", port: 4100, token: token)
    }
    #expect(throws: APIError(status: 401, message: "Unauthorized.")) {
        try checkCaller(host: "127.0.0.1:4100", authorization: nil, port: 4100, token: token)
    }
}

@Test func validatesStartRequests() throws {
    let folder = FileManager.default.temporaryDirectory.path
    let spec = try StartRequest(
        image: "docker.io/alpine:3.22", workspacePath: folder, cpus: 1, memoryMiB: 512
    )
    .validated()
    #expect(spec.image == "docker.io/library/alpine:3.22")
    #expect(throws: APIError.self) {
        try StartRequest(image: "alpine:3.22", workspacePath: folder, cpus: 1, memoryMiB: 512).validated()
    }
    #expect(throws: APIError.self) {
        try StartRequest(image: "docker.io/alpine", workspacePath: "relative", cpus: 1, memoryMiB: 512)
            .validated()
    }
    #expect(throws: APIError.self) {
        try StartRequest(image: "docker.io/alpine", workspacePath: folder, cpus: 0, memoryMiB: 512)
            .validated()
    }
    #expect(throws: APIError.self) {
        try StartRequest(image: "docker.io/alpine", workspacePath: folder, cpus: 1, memoryMiB: 16).validated()
    }
}

@Test func validatesExecRequests() throws {
    let command = try ExecRequest(argv: ["ls"], cwd: nil, env: nil).validated()
    #expect(command.cwd == "/workspace")
    #expect(throws: APIError.self) { try ExecRequest(argv: [], cwd: nil, env: nil).validated() }
    #expect(throws: APIError.self) { try ExecRequest(argv: ["ls"], cwd: "tmp", env: nil).validated() }
    #expect(throws: APIError.self) { try ExecRequest(argv: ["ls"], cwd: nil, env: ["A=B": "c"]).validated() }
}

@Test func requestEnvironmentOverridesTheImage() {
    let merged = SandboxHost.merge(
        ["PATH=/bin", "LANG=C.UTF-8", "EMPTY="], ["PATH": "/opt/bin", "X": "a=b"])
    #expect(merged == ["EMPTY=", "LANG=C.UTF-8", "PATH=/opt/bin", "X=a=b"])
}

@Test func encodesExecEventsAsNDJSON() {
    #expect(ndjsonLine(.stdout(Data("hi\n".utf8))) == "{\"stdout\":\"aGkK\"}\n")
    #expect(ndjsonLine(.stderr(Data("!".utf8))) == "{\"stderr\":\"IQ==\"}\n")
    #expect(ndjsonLine(.exit(3)) == "{\"exitCode\":3}\n")
}
