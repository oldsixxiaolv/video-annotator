import React from 'react';
import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion';

/**
 * Reference Remotion scene corresponding to the rendered clips in this folder.
 * Regression introduced between v1-baseline.mp4 and v2-regression.mp4:
 *   Line 25: "$49" -> "$48" (single-digit pricing typo, ~18×28 px on 1280×720).
 */
export const PricingScene: React.FC<{ price?: string }> = ({ price = '$49' }) => {
  const frame = useCurrentFrame();
  const y = interpolate(frame, [0, 18], [16, 0], { extrapolateRight: 'clamp' });
  const opacity = interpolate(frame, [0, 14], [0, 1], { extrapolateRight: 'clamp' });

  return (
    <AbsoluteFill style={{ backgroundColor: '#fafafa', fontFamily: 'Inter, system-ui, sans-serif', padding: 64 }}>
      <div style={{ fontSize: 13, letterSpacing: '0.08em', textTransform: 'uppercase', color: '#71717a' }}>
        Q1 Product Launch · Pricing
      </div>
      <h1 style={{ fontSize: 44, margin: '8px 0 28px', color: '#09090b', letterSpacing: '-0.03em' }}>
        Simple plans for teams shipping video.
      </h1>
      <div style={{ display: 'flex', gap: 24, opacity, transform: `translateY(${y}px)` }}>
        <div style={{ flex: 1, background: '#fff', border: '1px solid #e4e4e7', borderRadius: 12, padding: 28 }}>
          <div style={{ fontSize: 14, color: '#52525b' }}>Pro</div>
          <div style={{ fontSize: 48, fontWeight: 700, color: '#09090b', margin: '10px 0' }}>{price}</div>
          <div style={{ fontSize: 14, color: '#71717a' }}>per seat / month · local-first CLI &amp; MCP</div>
        </div>
      </div>
    </AbsoluteFill>
  );
};
