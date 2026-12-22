"use client";
import { useEffect, useRef, useState } from "react";

/**
 * Live camera QR scanning — a third input method alongside a USB/Bluetooth
 * HID scanner gun (types into the text field + Enter) and typing/pasting
 * the display ID manually. Opens the device camera (rear camera preferred
 * on phones/tablets via facingMode:"environment"), grabs frames onto an
 * offscreen canvas, and runs jsQR against each frame until it decodes a
 * QR code. On a decode, calls onDetected with the raw payload text — the
 * same string a HID scanner or manual entry would have produced — so it
 * feeds into the exact same resolve/validate path server-side; nothing
 * about how the text arrived is trusted differently.
 *
 * getUserMedia requires a secure context (HTTPS, or localhost for dev).
 * Camera access is opt-in per use (Cancel stops the stream immediately)
 * and every failure mode (no camera, permission denied, insecure context)
 * falls back cleanly to the always-available text input this sits next to.
 */
export default function CameraQrScanner({
  onDetected, onCancel,
}: {
  onDetected: (text: string) => void;
  onCancel: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function start() {
      if (!navigator.mediaDevices?.getUserMedia) {
        setError("Camera access isn't available in this browser (requires HTTPS or localhost).");
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          // a sharp frame matters more than anything else for a dense code; ask for HD and continuous focus
          video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 }, advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet] },
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }
        setReady(true);
        scanLoop();
      } catch {
        setError("Couldn't access the camera — check permissions, or use the text field below instead.");
      }
    }

    // Decoders, best first: the phone's own detector (Chrome / Android) when present, then ZXing (C++ compiled to WebAssembly,
    // served from /zxing_reader.wasm -- no CDN). The old jsQR decoder is gone: on photos of our own printed labels it read
    // 0 of 7 where ZXing read 7 of 7, even with the label filling the frame.
    type Detector = { detect: (src: CanvasImageSource) => Promise<{ rawValue: string }[]> };
    const BD = (window as unknown as { BarcodeDetector?: new (o: { formats: string[] }) => Detector }).BarcodeDetector;
    const detector: Detector | null = BD ? new BD({ formats: ["qr_code"] }) : null;
    const MAX_W = 960;
    type Zx = typeof import("zxing-wasm/reader");
    let zx: Zx | null = null;
    async function loadZx(): Promise<Zx> {
      if (zx) return zx;
      const m = await import("zxing-wasm/reader");
      m.setZXingModuleOverrides({ locateFile: (path: string, prefix: string) => (path.endsWith(".wasm") ? "/zxing_reader.wasm" : prefix + path) });
      zx = m;
      return m;
    }

    async function scanOnce(): Promise<string | null> {
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (!video || !canvas || video.readyState !== video.HAVE_ENOUGH_DATA) return null;
      if (detector) {
        try {
          const found = await detector.detect(video);
          if (found.length && found[0].rawValue) return found[0].rawValue;
        } catch { /* use ZXing below */ }
      }
      const k = Math.min(1, MAX_W / video.videoWidth);
      canvas.width = Math.round(video.videoWidth * k);
      canvas.height = Math.round(video.videoHeight * k);
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
      try {
        const { readBarcodes } = await loadZx();
        const res = await readBarcodes(frame, { formats: ["QRCode"], tryHarder: true, tryRotate: true, tryInvert: true, tryDownscale: true, maxNumberOfSymbols: 1 });
        return res[0]?.text || null;
      } catch {
        return null;
      }
    }

    async function scanLoop() {
      if (cancelled) return;
      const text = await scanOnce();
      if (cancelled) return;
      if (text) {
        onDetected(text);
        return; // stop the loop; parent unmounts this component on success
      }
      timerRef.current = window.setTimeout(scanLoop, 60);
    }

    start();
    return () => {
      cancelled = true;
      if (timerRef.current) clearTimeout(timerRef.current);
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="camera-scanner">
      {error ? (
        <div className="hint-text" style={{ color: "var(--red)", fontWeight: 600 }}>{error}</div>
      ) : (
        <>
          <video ref={videoRef} playsInline muted className="camera-scanner-video" />
          {!ready && <div className="hint-text">Starting camera…</div>}
          {ready && <div className="hint-text">Point the camera at the QR code.</div>}
        </>
      )}
      <canvas ref={canvasRef} style={{ display: "none" }} />
      <button className="btn btn-ghost" style={{ marginTop: 8 }} onClick={onCancel}>Cancel</button>
    </div>
  );
}
