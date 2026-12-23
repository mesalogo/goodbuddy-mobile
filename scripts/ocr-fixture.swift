import CoreGraphics
import CoreText
import Foundation
import Vision

// Render a pixel-only test sample and run Apple's local Vision OCR on it.
// No file paths or system data may be supplied by an MCP request.
guard CommandLine.arguments.count == 2 else { exit(2) }
let message = CommandLine.arguments[1]
let colorSpace = CGColorSpaceCreateDeviceRGB()
let width = 1000
let height = 220
guard let context = CGContext(data: nil, width: width, height: height,
                              bitsPerComponent: 8, bytesPerRow: width * 4,
                              space: colorSpace, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { exit(3) }
context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
context.fill(CGRect(x: 0, y: 0, width: width, height: height))
let attributes = [
    kCTFontAttributeName: CTFontCreateWithName("Helvetica-Bold" as CFString, 64, nil),
    kCTForegroundColorAttributeName: CGColor(gray: 0, alpha: 1)
] as CFDictionary
guard let attributed = CFAttributedStringCreate(nil, message as CFString, attributes) else { exit(3) }
context.textPosition = CGPoint(x: 40, y: 90)
CTLineDraw(CTLineCreateWithAttributedString(attributed), context)
guard let image = context.makeImage() else { exit(3) }
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["en-US"]
request.usesLanguageCorrection = false
try VNImageRequestHandler(cgImage: image).perform([request])
let recognized = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
let result = try JSONSerialization.data(withJSONObject: ["text": recognized.joined(separator: " ")])
FileHandle.standardOutput.write(result)
