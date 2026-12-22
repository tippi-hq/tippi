import Foundation
import ServiceManagement
import Testing
import TippiWakeShared

@testable import Tippi

/// After an app update the old helper still runs and cannot be reached. That must not crash the
/// app (TP-314), and the wake time must still get to the new helper.
@MainActor
@Suite(.timeLimit(.minutes(1)))
struct WakeHelperTests {
    @Test func restartsAnUnreachableHelperAndSendsTheWakeAgain() async throws {
        let service = FakeService()
        let (wakes, received) = AsyncStream.makeStream(of: Date?.self)
        let listener = NSXPCListener.anonymous()
        let delegate = HelperListener(received: received)
        listener.delegate = delegate
        listener.resume()
        defer { listener.invalidate() }

        let helper = WakeHelper(service: service) {
            service.registrations == 0 ? unreachable() : NSXPCConnection(listenerEndpoint: listener.endpoint)
        }
        let wakeAt = Date(timeIntervalSince1970: 1_800_000_000)
        helper.wake(at: wakeAt)

        var sent = wakes.makeAsyncIterator()
        #expect(await sent.next() == wakeAt)
        #expect(service.unregistrations == 1)
        #expect(service.registrations == 1)
    }

    @Test func restartsAHelperThatStaysUnreachableOnlyOnce() async throws {
        let service = FakeService()
        let (attempts, attempted) = AsyncStream.makeStream(of: Void.self)
        let helper = WakeHelper(service: service) {
            attempted.yield()
            return unreachable()
        }
        helper.wake(at: .now)

        var attempt = attempts.makeAsyncIterator()
        await attempt.next()
        await attempt.next()
        // Long enough for the second failure to come back and, wrongly, start another restart.
        try await Task.sleep(for: .milliseconds(500))
        #expect(service.registrations == 1)
    }
}

private func unreachable() -> NSXPCConnection {
    NSXPCConnection(machServiceName: "dev.tippi.wake.missing", options: [])
}

@MainActor
private final class FakeService: WakeHelperService {
    private(set) var status = SMAppService.Status.enabled
    private(set) var registrations = 0
    private(set) var unregistrations = 0

    func register() {
        registrations += 1
        status = .enabled
    }

    func unregister() async {
        unregistrations += 1
        status = .notRegistered
    }
}

private final class HelperListener: NSObject, NSXPCListenerDelegate, WakeScheduling {
    private let received: AsyncStream<Date?>.Continuation

    init(received: AsyncStream<Date?>.Continuation) { self.received = received }

    func listener(_ listener: NSXPCListener, shouldAcceptNewConnection connection: NSXPCConnection) -> Bool {
        connection.exportedInterface = NSXPCInterface(with: WakeScheduling.self)
        connection.exportedObject = self
        connection.resume()
        return true
    }

    func schedule(wakeAt: Date?, reply: @escaping @Sendable (String?) -> Void) {
        received.yield(wakeAt)
        reply(nil)
    }
}
