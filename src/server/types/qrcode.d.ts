/**
 * Minimal local declaration for the bundled `qrcode` package (v1.5.4). Only the
 * synchronous `create()` API used for offline QR SVG rendering is declared.
 */
declare module 'qrcode' {
  export interface QRCodeModules {
    size: number
    data: Uint8Array
  }
  export interface QRCodeResult {
    modules: QRCodeModules
    version: number
    maskPattern: number
  }
  const QRCode: {
    create(text: string, options?: { errorCorrectionLevel?: 'L' | 'M' | 'Q' | 'H'; version?: number }): QRCodeResult
  }
  export default QRCode
}
