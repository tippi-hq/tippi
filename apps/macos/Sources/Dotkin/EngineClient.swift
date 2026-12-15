import Foundation

/// The few engine calls the menu bar makes. Everything else goes through the web UI.
struct EngineClient: Sendable {
    let origin: URL
    let token: String

    private struct Paused: Codable { let paused: Bool }

    func isPausedAll() async throws -> Bool {
        let (data, _) = try await send("GET", "/v1/agents/paused")
        return try JSONDecoder().decode(Paused.self, from: data).paused
    }

    func setPausedAll(_ paused: Bool) async throws {
        _ = try await send("POST", paused ? "/v1/agents/pause" : "/v1/agents/resume")
    }

    private func send(_ method: String, _ path: String) async throws -> (Data, URLResponse) {
        var request = URLRequest(url: origin.appending(path: path))
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw URLError(.badServerResponse)
        }
        return (data, response)
    }
}
