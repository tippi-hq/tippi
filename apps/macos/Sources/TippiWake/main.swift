import Foundation
import IOKit.pwr_mgt
import TippiWakeShared

// The privileged wake helper: a launch daemon, registered by the app with SMAppService, that
// schedules the Mac to wake for tippi's next scheduled job. It does nothing else, and answers only
// the tippi app signed by its own team.

/// Schedules wakes under the helper's own name, so it only ever cancels its own.
final class Scheduler: NSObject, WakeScheduling {
    func schedule(wakeAt: Date?, reply: @escaping @Sendable (String?) -> Void) {
        cancelOwn()
        guard let wakeAt else { return reply(nil) }
        let result = IOPMSchedulePowerEvent(wakeAt as CFDate, WakeService.name as CFString, kIOPMAutoWake as CFString)
        reply(result == kIOReturnSuccess ? nil : "The Mac refused the wake time (\(result)).")
    }

    private func cancelOwn() {
        guard let events = IOPMCopyScheduledPowerEvents()?.takeRetainedValue() as? [[String: Any]] else { return }
        for event in events where event[kIOPMPowerEventAppNameKey] as? String == WakeService.name {
            guard let time = event[kIOPMPowerEventTimeKey] as? Date,
                  let type = event[kIOPMPowerEventTypeKey] as? String else { continue }
            IOPMCancelScheduledPowerEvent(time as CFDate, WakeService.name as CFString, type as CFString)
        }
    }
}

final class Listener: NSObject, NSXPCListenerDelegate {
    let requirement: String

    init(requirement: String) { self.requirement = requirement }

    func listener(_ listener: NSXPCListener, shouldAcceptNewConnection connection: NSXPCConnection) -> Bool {
        connection.setCodeSigningRequirement(requirement)
        connection.exportedInterface = NSXPCInterface(with: WakeScheduling.self)
        connection.exportedObject = Scheduler()
        connection.resume()
        return true
    }
}

guard let team = WakeService.teamIdentifier() else {
    FileHandle.standardError.write(Data("The wake helper only runs signed by a team.\n".utf8))
    exit(1)
}
let delegate = Listener(requirement: WakeService.requirement(identifier: WakeService.appIdentifier, team: team))
let listener = NSXPCListener(machServiceName: WakeService.name)
listener.delegate = delegate
listener.resume()
dispatchMain()
