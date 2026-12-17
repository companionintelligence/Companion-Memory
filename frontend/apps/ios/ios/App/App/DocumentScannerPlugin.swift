import AVFoundation
import Capacitor
import UIKit
import VisionKit

/// VisionKit presents its own crop, retake, page review and Save controls. Save returns a local
/// document to the app for review. Only the web app's subsequent explicit import can upload it.
@objc(DocumentScannerPlugin)
public final class DocumentScannerPlugin: CAPPlugin, CAPBridgedPlugin, VNDocumentCameraViewControllerDelegate {
    public let identifier = "DocumentScannerPlugin"
    public let jsName = "DocumentScanner"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "scan", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "releaseScan", returnType: CAPPluginReturnPromise),
    ]

    // Access the pending call, scanner, and file handoff only on the main queue.
    private var pending: CAPPluginCall?
    private weak var scanner: VNDocumentCameraViewController?
    private let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("MemoryDocumentScans", isDirectory: true)
    private var handoff: URL?

    public override func load() {
        // One scene per app. Remove a handoff interrupted by an app termination.
        try? FileManager.default.removeItem(at: directory)
    }

    private var inBundledApp: Bool {
        guard let url = webView?.url else { return false }
        return url.scheme == "capacitor" && url.host == "localhost" && url.port == nil
            && url.user == nil && url.password == nil
    }

    @objc func isAvailable(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            call.resolve(["available": self.inBundledApp && VNDocumentCameraViewController.isSupported])
        }
    }

    @objc func scan(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.inBundledApp, VNDocumentCameraViewController.isSupported else {
                call.reject("Document scanning is unavailable here.", "UNAVAILABLE")
                return
            }
            guard self.pending == nil, self.handoff == nil else {
                call.reject("Finish the current scan first.", "BUSY")
                return
            }
            self.pending = call
            AVCaptureDevice.requestAccess(for: .video) { allowed in
                DispatchQueue.main.async {
                    guard self.pending === call else { return }
                    guard allowed else {
                        self.pending = nil
                        call.reject("Allow camera access in Settings to scan documents.", "DENIED")
                        return
                    }
                    guard self.inBundledApp, let presenter = self.bridge?.viewController,
                          presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil else {
                        self.pending = nil
                        call.reject("Close the current screen and try scanning again.", "UNAVAILABLE")
                        return
                    }
                    let camera = VNDocumentCameraViewController()
                    camera.delegate = self
                    camera.modalPresentationStyle = .fullScreen
                    self.scanner = camera
                    presenter.present(camera, animated: true)
                }
            }
        }
    }

    public func documentCameraViewControllerDidCancel(_ controller: VNDocumentCameraViewController) {
        dismiss(controller) { call in
            self.pending = nil
            call.resolve(["cancelled": true])
        }
    }

    public func documentCameraViewController(_ controller: VNDocumentCameraViewController,
                                             didFailWithError error: Error) {
        dismiss(controller) { call in
            self.pending = nil
            call.reject("The camera could not complete this scan.", "CAMERA")
        }
    }

    private func dismiss(_ controller: VNDocumentCameraViewController, then finish: @escaping (CAPPluginCall) -> Void) {
        guard controller === scanner, let call = pending else { return }
        scanner = nil
        controller.delegate = nil
        controller.dismiss(animated: true) { finish(call) }
    }

    public func documentCameraViewController(_ controller: VNDocumentCameraViewController,
                                             didFinishWith scan: VNDocumentCameraScan) {
        dismiss(controller) { call in
            let count = scan.pageCount
            DispatchQueue.global(qos: .userInitiated).async {
                let result = Result {
                    try DocumentScanPDF.make(pageCount: count) { index in
                        try Self.normalized(scan.imageOfPage(at: index))
                    }
                }
                DispatchQueue.main.async {
                    self.finish(call, count: count, result: result)
                }
            }
        }
    }

    private static func normalized(_ image: UIImage) throws -> CGImage {
        let original = image.size
        guard original.width > 0, original.height > 0 else { throw DocumentScanPDF.Failure.image }
        let factor = min(image.scale, CGFloat(DocumentScanPDF.maxEdge) / max(original.width, original.height))
        let size = CGSize(width: floor(original.width * factor), height: floor(original.height * factor))
        guard size.width >= 1, size.height >= 1 else { throw DocumentScanPDF.Failure.image }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let page = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            let rect = CGRect(origin: .zero, size: size)
            UIColor.white.setFill()
            UIRectFill(rect)
            image.draw(in: rect) // Resolves UIImage orientation before recognition and embedding.
        }
        guard let pixels = page.cgImage else { throw DocumentScanPDF.Failure.image }
        return pixels
    }

    private func finish(_ call: CAPPluginCall, count: Int, result: Result<DocumentScanPDF, Error>) {
        defer { pending = nil }
        guard inBundledApp else {
            call.reject("Return to the app and scan again.", "UNAVAILABLE")
            return
        }
        let id = UUID().uuidString
        let file = directory.appendingPathComponent(id + ".pdf")
        do {
            let document = try result.get()
            guard let local = bridge?.portablePath(fromLocalURL: file),
                  local.scheme == "capacitor", local.host == "localhost" else {
                throw DocumentScanPDF.Failure.pdf
            }
            // Pass a short-lived local URL. Capacitor can log the prefix of a plugin
            // response, so never put page bytes or recognized text on that bridge.
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try document.data.write(to: file, options: [.atomic, .completeFileProtection])
            handoff = file
            DispatchQueue.main.asyncAfter(deadline: .now() + 60) { [weak self] in
                self?.removeHandoff(id)
            }
            call.resolve(["id": id, "webPath": local.absoluteString, "bytes": document.data.count,
                          "pageCount": count, "recognizedPages": document.recognizedPages])
        } catch DocumentScanPDF.Failure.pages {
            call.reject("Scan between 1 and 12 pages at a time.", "PAGE_COUNT")
        } catch DocumentScanPDF.Failure.size {
            call.reject("This scan exceeds 16 MB. Try fewer pages.", "SIZE")
        } catch {
            try? FileManager.default.removeItem(at: file)
            call.reject("Could not prepare the scanned PDF. Try fewer pages.", "PDF")
        }
    }

    @objc func releaseScan(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if self.inBundledApp, let id = call.getString("id") {
                self.removeHandoff(id)
            }
            call.resolve()
        }
    }

    private func removeHandoff(_ id: String) {
        guard let file = handoff, file.lastPathComponent == id + ".pdf" else { return }
        try? FileManager.default.removeItem(at: file)
        handoff = nil
    }
}
