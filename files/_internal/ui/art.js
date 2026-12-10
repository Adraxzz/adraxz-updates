/* Placeholder cover art for demo mode: moody monochrome SVGs, generated so no
   real artwork is bundled. Real covers come from Spotify once connected. */
(function () {
  function rng(seed) {
    let s = 0;
    for (const c of String(seed)) s = (s * 31 + c.charCodeAt(0)) >>> 0;
    return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  }

  const grain = (id) => `
    <filter id="g${id}"><feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" stitchTiles="stitch"/>
      <feColorMatrix values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 .5 0"/></filter>
    <filter id="b${id}"><feGaussianBlur stdDeviation="9"/></filter>
    <filter id="s${id}"><feGaussianBlur stdDeviation="2.2"/></filter>`;

  const motifs = {
    halo: (r, id) => `
      <ellipse cx="150" cy="300" rx="120" ry="150" fill="#0b0b0c" filter="url(#b${id})" opacity=".9"/>
      <circle cx="150" cy="150" r="58" fill="#111" filter="url(#b${id})"/>
      <ellipse cx="150" cy="78" rx="52" ry="12" stroke="#fff" stroke-width="5" fill="none" filter="url(#s${id})"/>
      <ellipse cx="150" cy="78" rx="52" ry="12" stroke="#fff" stroke-width="2" fill="none"/>`,
    clouds: (r, id) => Array.from({ length: 14 }, () =>
      `<circle cx="${r() * 300}" cy="${80 + r() * 200}" r="${25 + r() * 45}" fill="#${r() > .5 ? 'e8e8e8' : '9a9a9a'}" opacity="${.5 + r() * .5}" filter="url(#b${id})"/>`).join(''),
    cross: (r, id) => `
      <g filter="url(#s${id})" fill="#fff"><rect x="144" y="60" width="12" height="190"/><rect x="104" y="110" width="92" height="11"/></g>
      <g fill="#fff"><rect x="147" y="60" width="6" height="190"/><rect x="104" y="113" width="92" height="5"/></g>
      ${Array.from({ length: 50 }, () => `<circle cx="${r() * 300}" cy="${r() * 300}" r="${r() * 1.3}" fill="#fff" opacity="${r()}"/>`).join('')}`,
    mountain: (r, id) => `
      <path d="M0 230 L70 150 L105 175 L160 90 L210 160 L245 130 L300 200 L300 300 L0 300Z" fill="#cfcfcf"/>
      <path d="M160 90 L180 150 L150 200 L120 160Z M70 150 L85 200 L50 230Z M245 130 L260 190 L230 210Z" fill="#555" opacity=".7"/>
      <rect y="225" width="300" height="75" fill="#e6e6e6" opacity=".85"/>`,
    fence: (r, id) => `
      <g stroke="#bbb" stroke-width="1.6" opacity=".75">${Array.from({ length: 16 }, (_, i) => `<path d="M${i * 26 - 120} 300 L${i * 26 + 60} 110"/><path d="M${i * 26 - 40} 110 L${i * 26 + 140} 300"/>`).join('')}</g>
      <rect y="0" width="300" height="115" fill="#3a3a3e"/>
      <path d="M0 100 Q 75 90 150 104 T 300 96" stroke="#ddd" stroke-width="2.4" fill="none"/>
      <path d="M220 300 L235 60" stroke="#222" stroke-width="10"/>`,
    swirl: (r, id) => `
      <g fill="none" stroke="#fff" filter="url(#s${id})" opacity=".85">
        <path d="M40 260 C 20 120, 220 30, 270 140 S 120 260, 140 160" stroke-width="3"/>
        <path d="M60 280 C 40 150, 230 60, 260 160" stroke-width="1.2" opacity=".6"/></g>
      <circle cx="205" cy="90" r="6" fill="#fff" filter="url(#s${id})"/><circle cx="205" cy="90" r="2.5" fill="#fff"/>
      <circle cx="120" cy="200" r="3" fill="#fff"/>`,
    star: (r, id) => `<rect width="300" height="300" fill="#ededed"/>
      <path d="M150 52 L176 124 L252 126 L192 172 L214 246 L150 202 L86 246 L108 172 L48 126 L124 124Z" fill="#0b0b0c"/>`,
    figure: (r, id) => `
      <rect width="300" height="300" fill="#3b4250" opacity=".55"/>
      <ellipse cx="150" cy="70" rx="120" ry="60" fill="#c8d0e0" opacity=".35" filter="url(#b${id})"/>
      <rect y="210" width="300" height="90" fill="#59627a" opacity=".6"/>
      <path d="M150 120 c 9 0 13 8 12 16 l 8 4 l 6 56 l -6 2 l -2 52 l -8 0 l -2 -44 l -4 44 l -8 0 l -2 -52 l -6 -2 l 6 -56 l 8 -4 c -1 -8 3 -16 12 -16z" fill="#0d0f14"/>`,
    moon: (r, id) => `
      <circle cx="${110 + r() * 80}" cy="${90 + r() * 60}" r="46" fill="#eee" filter="url(#s${id})"/>
      <circle cx="${110 + r() * 80}" cy="${90 + r() * 60}" r="60" fill="#fff" opacity=".08" filter="url(#b${id})"/>
      <path d="M0 250 Q 150 205 300 250 L300 300 L0 300Z" fill="#050505"/>`,
    hood: (r, id) => `
      <ellipse cx="150" cy="120" rx="110" ry="80" fill="#888" opacity=".35" filter="url(#b${id})"/>
      <path d="M60 300 C 60 180, 95 100, 150 95 C 205 100, 240 180, 240 300Z" fill="#0c0c0c"/>
      <path d="M115 175 C 118 140, 182 140, 185 175 C 178 205, 122 205, 115 175Z" fill="#000"/>`,
    text: (r, id, label) => `
      <text x="150" y="168" text-anchor="middle" font-family="Georgia, 'Times New Roman', serif" font-size="${label && label.length > 9 ? 34 : 44}" fill="#f2f2f2" letter-spacing="-1" filter="url(#s${id})" opacity=".55">${label}</text>
      <text x="150" y="168" text-anchor="middle" font-family="Georgia, 'Times New Roman', serif" font-size="${label && label.length > 9 ? 34 : 44}" fill="#f2f2f2" letter-spacing="-1">${label}</text>
      ${Array.from({ length: 22 }, () => { const x = 70 + r() * 160; return `<path d="M${x} 172 l0 ${6 + r() * 26}" stroke="#ddd" stroke-width="${.8 + r()}"/>`; }).join('')}`,
  };

  window.makeArt = function (seed, motif, label) {
    const r = rng(seed + motif);
    const id = Math.floor(r() * 1e6);
    const base = Math.floor(14 + r() * 30);
    const hi = Math.min(base + 40 + Math.floor(r() * 40), 140);
    const draw = (motifs[motif] || motifs.moon)(r, id, (label || '').toUpperCase());
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300">
      <defs>${grain(id)}
        <radialGradient id="r${id}" cx="${30 + r() * 40}%" cy="${20 + r() * 40}%" r="85%">
          <stop offset="0" stop-color="rgb(${hi},${hi},${hi + 4})"/><stop offset="1" stop-color="rgb(${base},${base},${base + 2})"/>
        </radialGradient></defs>
      <rect width="300" height="300" fill="url(#r${id})"/>${draw}
      <rect width="300" height="300" filter="url(#g${id})" opacity=".16"/>
      <rect width="300" height="300" fill="none" stroke="#000" stroke-opacity=".35" stroke-width="2"/></svg>`;
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  };
})();
