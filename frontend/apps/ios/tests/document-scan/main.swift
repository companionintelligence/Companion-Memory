import CoreGraphics
import CoreText
import Foundation
import PDFKit

// Run from frontend/apps/ios on a Mac with the system Vision framework.
// swiftc ios/App/App/DocumentScanPDF.swift tests/document-scan/main.swift -o /tmp/check-scan && /tmp/check-scan
// Synthetic text only. No camera, server or personal data needed.
func fixture(_ text: String, _ width: Int, _ height: Int) -> CGImage {
    let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                            bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
    context.setFillColor(CGColor(gray: 1, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    context.setFillColor(CGColor(gray: 0, alpha: 1))
    let font = CTFontCreateWithName("Helvetica" as CFString, 64, nil)
    let label = NSAttributedString(string: text, attributes: [NSAttributedString.Key(kCTFontAttributeName as String): font])
    context.textPosition = CGPoint(x: 96, y: height - 180)
    CTLineDraw(CTLineCreateWithAttributedString(label), context)
    return context.makeImage()!
}

for count in [0, DocumentScanPDF.maxPages + 1] {
    do {
        _ = try DocumentScanPDF.make(pageCount: count) { _ in fatalError("read outside page bounds") }
        fatalError("accepted invalid count")
    } catch DocumentScanPDF.Failure.pages {}
}

let result = try DocumentScanPDF.make(pageCount: 3) { index in
    switch index {
    case 0: return fixture("Garden receipt", 900, 1200)
    case 1: return fixture("", 900, 1200)
    default: return fixture("Medical invoice", 1200, 900)
    }
}
guard let pdf = PDFDocument(data: result.data), pdf.pageCount == 3,
      let first = pdf.page(at: 0), let blank = pdf.page(at: 1), let last = pdf.page(at: 2) else {
    fatalError("invalid PDF")
}
precondition(result.recognizedPages == 2)
precondition(first.string?.localizedCaseInsensitiveContains("Garden") == true)
precondition(blank.string?.isEmpty != false)
precondition(last.string?.localizedCaseInsensitiveContains("invoice") == true)
precondition(first.bounds(for: .mediaBox).width < first.bounds(for: .mediaBox).height)
precondition(last.bounds(for: .mediaBox).width > last.bounds(for: .mediaBox).height)
let selection = pdf.findString("Garden", withOptions: .caseInsensitive).first!
let selected = selection.bounds(for: first)
precondition(selected.minY > first.bounds(for: .mediaBox).midY)
// The fixture's first word spans roughly 140 points. Scaling only the text matrix once
// collapsed it to 50, joining words in other PDF readers even when PDFKit found them.
precondition((100...180).contains(selected.width))
print("Searchable PDF, page count, partial OCR, order, orientation, selection and limits passed.")
