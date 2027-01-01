import Foundation

/// Dyes the colors of Threebot's own avatar for a Bot's color: the clouds take it, and the sky behind
/// them goes darker and leans toward indigo, or toward red for warm colors. The same maths as
/// shared/avatar-night.mts, so the two stay one avatar; violet and purple keep the original artwork.
public struct QuickComposeNightDye: Sendable {
    private struct Oklch { var l: Double, c: Double, h: Double }

    private static let crest = (l: 0.55, c: 0.17), darkest = 0.2, indigo = 285.0
    private let original: Bool
    private let hue: Double, strength: Double, cloud: Double, sky: Double, lean: Double

    public init(fill: QuickComposeColor) {
        original = fill == QuickComposeColor.named["purple"] || fill == QuickComposeColor.named["violet"]
        let dye = Self.oklch(fill), grey = dye.c < 0.02
        hue = grey ? Self.indigo : dye.h
        strength = grey ? 0.014 : dye.c
        cloud = min(max(dye.l, 0.36), 0.9)
        sky = min(max(cloud - 0.27, 0.17), 0.44)
        lean = min(max((Self.indigo - hue + 540).truncatingRemainder(dividingBy: 360) - 180, -22), 22)
    }

    /// The artwork's color `hex` in this dye.
    public func callAsFunction(_ hex: UInt32) -> QuickComposeColor {
        let color = QuickComposeColor(hex: hex)
        if original { return color }
        let art = Self.oklch(color)
        // Starlight stays starlight, with a breath of the color.
        if art.l > 0.8 { return Self.color(Oklch(l: art.l, c: art.c * strength / Self.crest.c, h: hue)) }
        let depth = min(max((Self.crest.l - art.l) / (Self.crest.l - Self.darkest), 0), 1)
        let l = art.l >= Self.crest.l
            ? cloud + (art.l - Self.crest.l) * min(0.6, (0.97 - cloud) / (0.8 - Self.crest.l))
            : cloud - (cloud - sky) * (Self.crest.l - art.l) / (Self.crest.l - Self.darkest)
        return Self.color(Oklch(l: max(0.08, l), c: strength * (1 - 0.18 * depth), h: (hue + lean * depth + 360).truncatingRemainder(dividingBy: 360)))
    }

    private static func oklch(_ color: QuickComposeColor) -> Oklch {
        func linear(_ v: Double) -> Double { v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }
        let r = linear(color.red), g = linear(color.green), b = linear(color.blue)
        let x = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
        let y = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
        let z = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
        let a = 1.9779984951 * x - 2.428592205 * y + 0.4505937099 * z
        let k = 0.0259040371 * x + 0.7827717662 * y - 0.808675766 * z
        let l = 0.2104542553 * x + 0.793617785 * y - 0.0040720468 * z
        return Oklch(l: l, c: hypot(a, k), h: (atan2(k, a) * 180 / .pi + 360).truncatingRemainder(dividingBy: 360))
    }

    /// As sRGB, losing chroma until it fits.
    private static func color(_ wanted: Oklch) -> QuickComposeColor {
        let angle = wanted.h * .pi / 180
        var chroma = wanted.c
        while true {
            let a = chroma * cos(angle), k = chroma * sin(angle)
            let x = pow(wanted.l + 0.3963377774 * a + 0.2158037573 * k, 3)
            let y = pow(wanted.l - 0.1055613458 * a - 0.0638541728 * k, 3)
            let z = pow(wanted.l - 0.0894841775 * a - 1.291485548 * k, 3)
            let r = 4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z
            let g = -1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z
            let b = -0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z
            if chroma > 0, [r, g, b].contains(where: { $0 < -0.0005 || $0 > 1.0005 }) { chroma = max(0, chroma - 0.004); continue }
            func encoded(_ v: Double) -> Double { let s = min(max(v, 0), 1); return s <= 0.0031308 ? 12.92 * s : 1.055 * pow(s, 1 / 2.4) - 0.055 }
            return QuickComposeColor(red: encoded(r), green: encoded(g), blue: encoded(b))
        }
    }
}
