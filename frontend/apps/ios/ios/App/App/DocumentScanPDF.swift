import CoreGraphics
import CoreText
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision

/// No network, persistence or photo-library access. Work one page at a time, including on OCR failure.
struct DocumentScanPDF {
    static let maxPages = 12
    static let maxBytes = 16 * 1024 * 1024
    static let maxEdge = 2400

    enum Failure: Error { case pages, size, image, pdf }

    let data: Data
    let recognizedPages: Int

    static func make(pageCount: Int, image: (Int) throws -> CGImage) throws -> Self {
        guard (1...maxPages).contains(pageCount) else { throw Failure.pages }
        let data = NSMutableData()
        var box = CGRect(x: 0, y: 0, width: 612, height: 792)
        guard let consumer = CGDataConsumer(data: data),
              let pdf = CGContext(consumer: consumer, mediaBox: &box, nil) else {
            throw Failure.pdf
        }

        var remaining = maxBytes
        var recognized = 0
        for index in 0..<pageCount {
            try autoreleasepool {
                let source = try image(index)
                let edge = max(source.width, source.height)
                guard edge > 0, edge <= maxEdge else { throw Failure.image }

                // Preserve the scan's aspect ratio, including landscape pages and long receipts.
                let scale = 792 / CGFloat(edge)
                var bounds = CGRect(x: 0, y: 0, width: CGFloat(source.width) * scale,
                                    height: CGFloat(source.height) * scale)
                let pageBox = Data(bytes: &bounds, count: MemoryLayout<CGRect>.size)
                let jpeg = try compressed(source, remaining: &remaining)
                pdf.beginPDFPage([kCGPDFContextMediaBox as String: pageBox] as CFDictionary)
                // Draw text first. The scan remains visually authoritative, even for PDF viewers
                // that mishandle invisible text. A blank page still gets its original image.
                if drawText(for: source, in: bounds, on: pdf) { recognized += 1 }
                pdf.draw(jpeg, in: bounds)
                pdf.endPDFPage()
                guard data.length <= maxBytes else { throw Failure.size }
            }
        }
        pdf.closePDF()
        guard data.length <= maxBytes else { throw Failure.size }
        guard data.length > 0 else { throw Failure.pdf }
        return Self(data: data as Data, recognizedPages: recognized)
    }

    /// JPEG-backed images allow Quartz to embed compressed bytes directly into the PDF.
    /// Encode only the normalized pixels. No EXIF metadata or camera coordinates are copied.
    private static func compressed(_ image: CGImage, remaining: inout Int) throws -> CGImage {
        let bytes = NSMutableData()
        guard let encoder = CGImageDestinationCreateWithData(bytes, UTType.jpeg.identifier as CFString, 1, nil)
        else { throw Failure.image }
        CGImageDestinationAddImage(encoder, image, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
        guard CGImageDestinationFinalize(encoder) else { throw Failure.image }
        guard bytes.length <= remaining else { throw Failure.size }
        remaining -= bytes.length
        guard let provider = CGDataProvider(data: bytes),
              let jpeg = CGImage(jpegDataProviderSource: provider, decode: nil, shouldInterpolate: true,
                                 intent: .defaultIntent) else { throw Failure.image }
        return jpeg
    }

    private static func drawText(for image: CGImage, in bounds: CGRect, on pdf: CGContext) -> Bool {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        if #available(iOS 16.0, macOS 13.0, *) {
            request.automaticallyDetectsLanguage = true
        }
        do {
            try VNImageRequestHandler(cgImage: image).perform([request])
        } catch {
            return false
        }

        var wroteText = false
        let font = CTFontCreateWithName("Helvetica" as CFString, 12, nil)
        let fontKey = NSAttributedString.Key(kCTFontAttributeName as String)
        pdf.saveGState()
        defer { pdf.restoreGState() }
        pdf.setTextDrawingMode(.invisible)
        for observation in request.results ?? [] {
            guard let candidate = observation.topCandidates(1).first else { continue }
            let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { continue }
            let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: [fontKey: font]))
            var ascent: CGFloat = 0, descent: CGFloat = 0
            let width = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, nil))
            // Both Vision and a raw PDF context use the lower-left as the origin.
            let normalized = observation.boundingBox
            let rect = normalized.applying(CGAffineTransform(scaleX: bounds.width, y: bounds.height))
                .intersection(bounds)
            guard width > 0, ascent + descent > 0, !rect.isEmpty else { continue }
            let sy = rect.height / (ascent + descent)
            // Scale the context, including CoreText's advances, so other PDF readers
            // keep word boundaries and selections aligned with the photographed line.
            pdf.saveGState()
            pdf.translateBy(x: rect.minX, y: rect.minY + descent * sy)
            pdf.scaleBy(x: rect.width / width, y: sy)
            pdf.textMatrix = .identity
            pdf.textPosition = .zero
            CTLineDraw(line, pdf)
            pdf.restoreGState()
            wroteText = true
        }
        return wroteText
    }
}
