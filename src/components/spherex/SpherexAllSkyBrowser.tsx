/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * BLACK STAR ORBIT — Interactive SPHEREx All-Sky HiPS Browser
 * Explore the infrared sky using the official SPHEREx DR1 HiPS all-sky cube.
 * Click any sky position to retrieve tile metadata and a 102-band spectrum.
 */

import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  Telescope,
  Loader2,
  AlertCircle,
  Crosshair,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  ExternalLink,
  Download,
  Info,
  Globe,
  Map,
  Navigation,
} from 'lucide-react';
import { useTheme } from '../../context/ThemeContext.tsx';

interface HipsTileInfo {
  source: string;
  hipsUrl: string;
  hipsOrder: number;
  nside: number;
  healpixPixel: number;
  tileDirectory: number;
  cubeUrl: string;
  tileSize: number;
  cubeDepth: number;
  wavelengthRangeMicrons: [number, number] | null;
  blankDichroicLayers: number[];
  coverageNote: string;
}

interface HipsSpectrumPoint {
  layer: number;
  wavelengthMicrons: number;
  fluxMilliJansky: number | null;
  backgroundSurfaceBrightness: number | null;
  aperturePixels: number;
  flaggedPixels: number;
  medianHits: number | null;
  blank: boolean;
}

interface HipsSpectrumResult {
  source: string;
  hipsUrl: string;
  cubeUrl: string;
  hipsOrder: number;
  healpixPixel: number;
  tileDirectory: number;
  pixel: { x: number; y: number; width: number; height: number };
  wavelengthRangeMicrons: [number, number];
  blankDichroicLayers: number[];
  spectrum: HipsSpectrumPoint[];
  spectrumUse: string;
  flagsPolicy: string;
  notes: string[];
}

// Aitoff projection: maps (lon, lat) in radians to 2D plane
function aitoffProject(raDeg: number, decDeg: number): { x: number; y: number } {
  const lambda = ((raDeg - 180) * Math.PI) / 180; // center at RA=180
  const phi = (decDeg * Math.PI) / 180;
  const alpha = Math.acos(Math.cos(phi) * Math.cos(lambda / 2));
  const sinc = alpha === 0 ? 1 : Math.sin(alpha) / alpha;
  const x = (2 * Math.cos(phi) * Math.sin(lambda / 2)) / sinc;
  const y = (Math.sin(phi)) / sinc;
  return { x, y };
}

// Inverse Aitoff projection
function aitoffUnproject(x: number, y: number): { raDeg: number; decDeg: number } {
  const z = Math.sqrt(1 - (x * x) / 4 - y * y);
  if (z === 0) return { raDeg: 180, decDeg: 0 };
  const alpha = Math.asin(z);
  const sinc = alpha === 0 ? 1 : Math.sin(alpha) / alpha;
  const phi = Math.asin(y * sinc);
  const lambda = 2 * Math.atan2(z * Math.cos(alpha) * x, 2 * (1 - y * y));
  const raDeg = ((lambda * 180) / Math.PI + 180 + 360) % 360;
  const decDeg = (phi * 180) / Math.PI;
  return { raDeg, decDeg };
}

export const SpherexAllSkyBrowser: React.FC = () => {
  const { isLight } = useTheme();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const [selectedRaDec, setSelectedRaDec] = useState<{ ra: number; dec: number } | null>(null);
  const [tileInfo, setTileInfo] = useState<HipsTileInfo | null>(null);
  const [spectrum, setSpectrum] = useState<HipsSpectrumResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [spectrumLoading, setSpectrumLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const dragStart = useRef({ x: 0, y: 0 });
  const [hoverRaDec, setHoverRaDec] = useState<{ ra: number; dec: number } | null>(null);

  // Draw the all-sky map
  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const rect = container.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    canvas.style.width = rect.width + 'px';
    canvas.style.height = rect.height + 'px';
    ctx.scale(dpr, dpr);

    const w = rect.width;
    const h = rect.height;
    const cx = w / 2 + pan.x;
    const cy = h / 2 + pan.y;
    const scale = Math.min(w, h) / 2.6 * zoom;

    // Clear
    ctx.fillStyle = isLight ? '#f8fafc' : '#020617';
    ctx.fillRect(0, 0, w, h);

    // Draw celestial sphere boundary (Aitoff ellipse)
    ctx.strokeStyle = isLight ? '#cbd5e1' : '#334155';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.ellipse(cx, cy, 2 * scale, scale, 0, 0, 2 * Math.PI);
    ctx.stroke();

    // Draw RA/Dec grid
    ctx.strokeStyle = isLight ? '#e2e8f0' : '#1e293b';
    ctx.lineWidth = 0.5;

    // Dec lines (every 30 degrees)
    for (let dec = -60; dec <= 60; dec += 30) {
      ctx.beginPath();
      for (let ra = 0; ra <= 360; ra += 2) {
        const { x, y } = aitoffProject(ra, dec);
        const px = cx + x * scale;
        const py = cy - y * scale;
        if (ra === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }

    // RA lines (every 30 degrees)
    for (let ra = 0; ra < 360; ra += 30) {
      ctx.beginPath();
      for (let dec = -89; dec <= 89; dec += 2) {
        const { x, y } = aitoffProject(ra, dec);
        const px = cx + x * scale;
        const py = cy - y * scale;
        if (dec === -89) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }

    // Draw equator (Dec=0) highlighted
    ctx.strokeStyle = isLight ? '#94a3b8' : '#475569';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let ra = 0; ra <= 360; ra += 2) {
      const { x, y } = aitoffProject(ra, 0);
      const px = cx + x * scale;
      const py = cy - y * scale;
      if (ra === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();

    // Draw selected position
    if (selectedRaDec) {
      const { x, y } = aitoffProject(selectedRaDec.ra, selectedRaDec.dec);
      const px = cx + x * scale;
      const py = cy - y * scale;
      ctx.strokeStyle = '#22d3ee';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(px, py, 8, 0, 2 * Math.PI);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(px - 12, py);
      ctx.lineTo(px + 12, py);
      ctx.moveTo(px, py - 12);
      ctx.lineTo(px, py + 12);
      ctx.stroke();
    }

    // Draw hover position
    if (hoverRaDec) {
      const { x, y } = aitoffProject(hoverRaDec.ra, hoverRaDec.dec);
      const px = cx + x * scale;
      const py = cy - y * scale;
      ctx.fillStyle = isLight ? 'rgba(34,211,238,0.3)' : 'rgba(34,211,238,0.5)';
      ctx.beginPath();
      ctx.arc(px, py, 4, 0, 2 * Math.PI);
      ctx.fill();
    }

    // Draw labels
    ctx.fillStyle = isLight ? '#64748b' : '#64748b';
    ctx.font = '10px monospace';
    ctx.fillText('RA →', cx + 2 * scale - 30, cy + 15);
    ctx.fillText('Dec ↑', cx - 5, cy - scale - 5);

    // Grid labels
    ctx.font = '9px monospace';
    for (let ra = 0; ra < 360; ra += 60) {
      const { x, y } = aitoffProject(ra, -75);
      const px = cx + x * scale;
      const py = cy - y * scale;
      ctx.fillText(`${ra}°`, px - 8, py + 12);
    }
    for (let dec = -60; dec <= 60; dec += 30) {
      if (dec === 0) continue;
      const { x } = aitoffProject(180, dec);
      const px = cx + x * scale;
      const py = cy - (dec / 90) * scale;
      ctx.fillText(`${dec > 0 ? '+' : ''}${dec}°`, px + 5, py);
    }
  }, [isLight, selectedRaDec, hoverRaDec, zoom, pan]);

  // Handle canvas click
  const handleCanvasClick = useCallback(
    async (e: React.MouseEvent<HTMLCanvasElement>) => {
      if (isDragging) return;
      const canvas = canvasRef.current;
      const container = containerRef.current;
      if (!canvas || !container) return;

      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      const w = rect.width;
      const h = rect.height;
      const cx = w / 2 + pan.x;
      const cy = h / 2 + pan.y;
      const scale = Math.min(w, h) / 2.6 * zoom;

      const normX = (x - cx) / scale;
      const normY = -(y - cy) / scale;

      // Check if inside Aitoff ellipse
      if ((normX * normX) / 4 + normY * normY > 1) return;

      const { raDeg, decDeg } = aitoffUnproject(normX, normY);
      setSelectedRaDec({ ra: raDeg, dec: decDeg });
      setError(null);

      // Fetch tile info
      setLoading(true);
      try {
        const tileRes = await fetch(`/api/spherex/hips-tile?ra=${raDeg.toFixed(6)}&dec=${decDeg.toFixed(6)}`);
        const tileData = await tileRes.json();
        if (!tileRes.ok) throw new Error(tileData.error || 'Tile lookup failed');
        setTileInfo(tileData);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to fetch tile info');
      } finally {
        setLoading(false);
      }
    },
    [isDragging, pan, zoom]
  );

  // Fetch spectrum for selected position
  const fetchSpectrum = useCallback(async () => {
    if (!selectedRaDec) return;
    setSpectrumLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/spherex/hips-cube?ra=${selectedRaDec.ra.toFixed(6)}&dec=${selectedRaDec.dec.toFixed(6)}`
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Spectrum extraction failed');
      setSpectrum(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch spectrum');
      setSpectrum(null);
    } finally {
      setSpectrumLoading(false);
    }
  }, [selectedRaDec]);

  // Mouse handlers for panning
  const handleMouseDown = (e: React.MouseEvent) => {
    setIsDragging(true);
    dragStart.current = { x: e.clientX - pan.x, y: e.clientY - pan.y };
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (isDragging) {
      setPan({ x: e.clientX - dragStart.current.x, y: e.clientY - dragStart.current.y });
    } else {
      // Update hover position
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const w = rect.width;
      const h = rect.height;
      const cx = w / 2 + pan.x;
      const cy = h / 2 + pan.y;
      const scale = Math.min(w, h) / 2.6 * zoom;
      const normX = (x - cx) / scale;
      const normY = -(y - cy) / scale;
      if ((normX * normX) / 4 + normY * normY <= 1) {
        const { raDeg, decDeg } = aitoffUnproject(normX, normY);
        setHoverRaDec({ ra: raDeg, dec: decDeg });
      } else {
        setHoverRaDec(null);
      }
    }
  };

  const handleMouseUp = () => setIsDragging(false);

  const handleZoomIn = () => setZoom((z) => Math.min(z * 1.5, 8));
  const handleZoomOut = () => setZoom((z) => Math.max(z / 1.5, 0.5));
  const handleReset = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setSelectedRaDec(null);
    setTileInfo(null);
    setSpectrum(null);
    setError(null);
  };

  const downloadSpectrumCsv = () => {
    if (!spectrum) return;
    const lines = ['layer,wavelength_um,flux_mJy,background_MJy_sr,aperture_pixels,flagged_pixels,median_hits,blank'];
    for (const p of spectrum.spectrum) {
      lines.push(
        [p.layer, p.wavelengthMicrons, p.fluxMilliJansky ?? '', p.backgroundSurfaceBrightness ?? '', p.aperturePixels, p.flaggedPixels, p.medianHits ?? '', p.blank].join(',')
      );
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `spherex-hips-spectrum-ra${selectedRaDec?.ra.toFixed(4)}-dec${selectedRaDec?.dec.toFixed(4)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex flex-col gap-4">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Globe className={`w-5 h-5 ${isLight ? 'text-[#d44d5c]' : 'text-cyan-400'}`} />
          <div>
            <h3 className={`text-lg font-semibold ${isLight ? 'text-[#1a1a1a]' : 'text-slate-100'}`}>
              SPHEREx All-Sky HiPS Browser
            </h3>
            <p className={`text-xs ${isLight ? 'text-[#666]' : 'text-slate-400'}`}>
              Interactive infrared sky exploration using the official SPHEREx DR1 HiPS cube
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={handleZoomIn}
            className={`p-2 rounded-lg ${isLight ? 'bg-white border border-[#1a1a1a]/20 hover:bg-[#f0f0f0]' : 'bg-slate-800 hover:bg-slate-700'}`}
            title="Zoom in"
          >
            <ZoomIn className="w-4 h-4" />
          </button>
          <button
            onClick={handleZoomOut}
            className={`p-2 rounded-lg ${isLight ? 'bg-white border border-[#1a1a1a]/20 hover:bg-[#f0f0f0]' : 'bg-slate-800 hover:bg-slate-700'}`}
            title="Zoom out"
          >
            <ZoomOut className="w-4 h-4" />
          </button>
          <button
            onClick={handleReset}
            className={`p-2 rounded-lg ${isLight ? 'bg-white border border-[#1a1a1a]/20 hover:bg-[#f0f0f0]' : 'bg-slate-800 hover:bg-slate-700'}`}
            title="Reset view"
          >
            <RotateCcw className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Main content */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Sky map */}
        <div className="lg:col-span-2">
          <div
            ref={containerRef}
            className={`relative rounded-xl overflow-hidden border ${isLight ? 'border-[#1a1a1a]/20 bg-white' : 'border-slate-700 bg-slate-900'}`}
            style={{ height: '500px' }}
          >
            <canvas
              ref={canvasRef}
              onClick={handleCanvasClick}
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
              onMouseLeave={handleMouseUp}
              className="cursor-crosshair w-full h-full"
            />
            {loading && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/30">
                <Loader2 className="w-8 h-8 animate-spin text-cyan-400" />
              </div>
            )}
            {hoverRaDec && !isDragging && (
              <div
                className={`absolute bottom-2 left-2 px-2 py-1 rounded text-xs font-mono ${isLight ? 'bg-white/90 text-[#1a1a1a]' : 'bg-slate-900/90 text-cyan-300'}`}
              >
                RA {hoverRaDec.ra.toFixed(2)}° · Dec {hoverRaDec.dec.toFixed(2)}°
              </div>
            )}
          </div>
          <p className={`text-xs mt-2 ${isLight ? 'text-[#666]' : 'text-slate-400'}`}>
            Click anywhere on the sky map to select a position. Drag to pan, use zoom controls to magnify.
          </p>
        </div>

        {/* Info panel */}
        <div className="flex flex-col gap-3">
          {/* Selected position */}
          <div className={`rounded-xl p-4 border ${isLight ? 'bg-white border-[#1a1a1a]/20' : 'bg-slate-800 border-slate-700'}`}>
            <div className="flex items-center gap-2 mb-2">
              <Crosshair className={`w-4 h-4 ${isLight ? 'text-[#d44d5c]' : 'text-cyan-400'}`} />
              <h4 className={`font-semibold text-sm ${isLight ? 'text-[#1a1a1a]' : 'text-slate-100'}`}>Selected Position</h4>
            </div>
            {selectedRaDec ? (
              <div className="space-y-1 text-sm font-mono">
                <div className={isLight ? 'text-[#333]' : 'text-slate-300'}>
                  RA: <span className={isLight ? 'text-[#d44d5c]' : 'text-cyan-400'}>{selectedRaDec.ra.toFixed(6)}°</span>
                </div>
                <div className={isLight ? 'text-[#333]' : 'text-slate-300'}>
                  Dec: <span className={isLight ? 'text-[#d44d5c]' : 'text-cyan-400'}>{selectedRaDec.dec.toFixed(6)}°</span>
                </div>
                {tileInfo && (
                  <>
                    <div className={`text-xs mt-2 pt-2 border-t ${isLight ? 'border-[#1a1a1a]/10 text-[#666]' : 'border-slate-600 text-slate-400'}`}>
                      HiPS Pixel: {tileInfo.healpixPixel}
                    </div>
                    <div className={`text-xs ${isLight ? 'text-[#666]' : 'text-slate-400'}`}>
                      Tile: Norder{tileInfo.hipsOrder} / Dir{tileInfo.tileDirectory}
                    </div>
                    {tileInfo.wavelengthRangeMicrons && (
                      <div className={`text-xs ${isLight ? 'text-[#666]' : 'text-slate-400'}`}>
                        λ: {tileInfo.wavelengthRangeMicrons[0].toFixed(2)}–{tileInfo.wavelengthRangeMicrons[1].toFixed(2)} µm
                      </div>
                    )}
                  </>
                )}
              </div>
            ) : (
              <p className={`text-sm ${isLight ? 'text-[#888]' : 'text-slate-500'}`}>Click on the sky map to select a position</p>
            )}
          </div>

          {/* Actions */}
          {selectedRaDec && (
            <div className="flex flex-col gap-2">
              <button
                onClick={fetchSpectrum}
                disabled={spectrumLoading}
                className={`px-4 py-2 rounded-lg font-medium text-sm flex items-center justify-center gap-2 transition-colors ${
                  isLight
                    ? 'bg-[#d44d5c] hover:bg-[#c43d4c] text-white disabled:opacity-50'
                    : 'bg-cyan-500 hover:bg-cyan-400 text-slate-900 disabled:opacity-50'
                }`}
              >
                {spectrumLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Telescope className="w-4 h-4" />}
                {spectrumLoading ? 'Extracting Spectrum...' : 'Extract 102-Band Spectrum'}
              </button>
              {spectrum && (
                <button
                  onClick={downloadSpectrumCsv}
                  className={`px-4 py-2 rounded-lg font-medium text-sm flex items-center justify-center gap-2 ${isLight ? 'bg-white border border-[#1a1a1a]/20 hover:bg-[#f0f0f0] text-[#1a1a1a]' : 'bg-slate-700 hover:bg-slate-600 text-slate-200'}`}
                >
                  <Download className="w-4 h-4" />
                  Download Spectrum CSV
                </button>
              )}
            </div>
          )}

          {/* Error */}
          {error && (
            <div className={`rounded-lg p-3 flex items-start gap-2 ${isLight ? 'bg-red-50 border border-red-200' : 'bg-red-950/50 border border-red-900'}`}>
              <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
              <p className={`text-xs ${isLight ? 'text-red-700' : 'text-red-300'}`}>{error}</p>
            </div>
          )}

          {/* Spectrum preview */}
          {spectrum && (
            <div className={`rounded-xl p-4 border ${isLight ? 'bg-white border-[#1a1a1a]/20' : 'bg-slate-800 border-slate-700'}`}>
              <div className="flex items-center gap-2 mb-2">
                <Info className={`w-4 h-4 ${isLight ? 'text-[#d44d5c]' : 'text-cyan-400'}`} />
                <h4 className={`font-semibold text-sm ${isLight ? 'text-[#1a1a1a]' : 'text-slate-100'}`}>Spectrum Summary</h4>
              </div>
              <div className="space-y-1 text-xs font-mono">
                <div className={isLight ? 'text-[#333]' : 'text-slate-300'}>
                  Bands: <span className={isLight ? 'text-[#d44d5c]' : 'text-cyan-400'}>{spectrum.spectrum.length}</span>
                </div>
                <div className={isLight ? 'text-[#333]' : 'text-slate-300'}>
                  Range: <span className={isLight ? 'text-[#d44d5c]' : 'text-cyan-400'}>{spectrum.wavelengthRangeMicrons[0].toFixed(2)}–{spectrum.wavelengthRangeMicrons[1].toFixed(2)} µm</span>
                </div>
                <div className={isLight ? 'text-[#333]' : 'text-slate-300'}>
                  Use: <span className="text-amber-500">{spectrum.spectrumUse}</span>
                </div>
                <div className={`text-xs mt-2 pt-2 border-t ${isLight ? 'border-[#1a1a1a]/10 text-[#666]' : 'border-slate-600 text-slate-400'}`}>
                  {spectrum.notes[0]}
                </div>
              </div>
              <a
                href="https://irsa.ipac.caltech.edu/applications/spherex/tool-spectrophotometry"
                target="_blank"
                rel="noreferrer"
                className={`text-xs mt-2 flex items-center gap-1 ${isLight ? 'text-[#d44d5c] hover:underline' : 'text-cyan-400 hover:underline'}`}
              >
                IRSA Spectrophotometry Tool <ExternalLink className="w-3 h-3" />
              </a>
            </div>
          )}
        </div>
      </div>

      {/* Provenance notice */}
      <div className={`rounded-lg p-3 text-xs ${isLight ? 'bg-amber-50 border border-amber-200 text-amber-800' : 'bg-amber-950/30 border border-amber-900 text-amber-300'}`}>
        <strong>Provenance:</strong> All data from NASA/IPAC IRSA SPHEREx DR1 HiPS all-sky cube.
        Aperture spectra are visualization-only; use the IRSA Spectrophotometry Tool for science-grade spectra.
      </div>
    </div>
  );
};
