/**
 * Zero-dependency ISO/IEC 18004 QR Code SVG generator.
 * Byte mode, Error Correction Level M, Versions 1–6 (up to 106 UTF-8 bytes).
 */

const VERSION_SPECS = [
    null,
    // [totalCodewords, ecCodewordsPerBlock, group1Blocks, group1Data, group2Blocks, group2Data, alignCoords]
    { total: 26, ec: 10, g1b: 1, g1d: 16, g2b: 0, g2d: 0, align: [] },           // V1 (21x21)
    { total: 44, ec: 16, g1b: 1, g1d: 28, g2b: 0, g2d: 0, align: [6, 18] },      // V2 (25x25)
    { total: 70, ec: 26, g1b: 1, g1d: 44, g2b: 0, g2d: 0, align: [6, 22] },      // V3 (29x29)
    { total: 100, ec: 18, g1b: 2, g1d: 32, g2b: 0, g2d: 0, align: [6, 26] },     // V4 (33x33)
    { total: 134, ec: 24, g1b: 2, g1d: 43, g2b: 0, g2d: 0, align: [6, 30] },     // V5 (37x37)
    { total: 172, ec: 16, g1b: 4, g1d: 27, g2b: 0, g2d: 0, align: [6, 34] }      // V6 (41x41)
];

// GF(256) log / antilog tables with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(function initGF() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
        GF_EXP[i] = x;
        GF_LOG[x] = i;
        x <<= 1;
        if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) {
        GF_EXP[i] = GF_EXP[i - 255];
    }
})();

function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function polyMul(p, q) {
    const res = new Uint8Array(p.length + q.length - 1);
    for (let i = 0; i < p.length; i++) {
        for (let j = 0; j < q.length; j++) {
            res[i + j] ^= gfMul(p[i], q[j]);
        }
    }
    return res;
}

function rsGeneratorPoly(degree) {
    let g = new Uint8Array([1]);
    for (let i = 0; i < degree; i++) {
        g = polyMul(g, new Uint8Array([1, GF_EXP[i]]));
    }
    return g;
}

function rsComputeECC(data, ecCount) {
    const gen = rsGeneratorPoly(ecCount);
    const msg = new Uint8Array(data.length + ecCount);
    msg.set(data, 0);
    for (let i = 0; i < data.length; i++) {
        const coef = msg[i];
        if (coef !== 0) {
            for (let j = 0; j < gen.length; j++) {
                msg[i + j] ^= gfMul(gen[j], coef);
            }
        }
    }
    return msg.slice(data.length);
}

function chooseVersion(byteLen) {
    // Byte mode header: 4 bits mode + 8 bits length (for V1-V9) + 8*byteLen + up to 4 terminator
    const neededBits = 4 + 8 + byteLen * 8;
    for (let v = 1; v <= 6; v++) {
        const spec = VERSION_SPECS[v];
        const capacityBytes = spec.g1b * spec.g1d + spec.g2b * spec.g2d;
        if (neededBits <= capacityBytes * 8) {
            return v;
        }
    }
    throw new Error(`QR payload too long (${byteLen} bytes, max 106 bytes)`);
}

function encodeDataCodewords(bytes, version) {
    const spec = VERSION_SPECS[version];
    const capacityBytes = spec.g1b * spec.g1d + spec.g2b * spec.g2d;
    const capacityBits = capacityBytes * 8;

    const bits = [];
    const pushBits = (val, len) => {
        for (let i = len - 1; i >= 0; i--) {
            bits.push((val >> i) & 1);
        }
    };

    // Byte mode indicator = 0100
    pushBits(0b0100, 4);
    // Character count indicator (8 bits for V1-V9)
    pushBits(bytes.length, 8);
    // Data bytes
    for (let i = 0; i < bytes.length; i++) {
        pushBits(bytes[i], 8);
    }
    // Terminator (up to 4 zero bits)
    const termLen = Math.min(4, capacityBits - bits.length);
    for (let i = 0; i < termLen; i++) bits.push(0);
    // Pad to byte boundary
    while (bits.length % 8 !== 0) bits.push(0);

    const codewords = [];
    for (let i = 0; i < bits.length; i += 8) {
        let byte = 0;
        for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
        codewords.push(byte);
    }

    // Pad codewords alternating 0xEC, 0x11
    let padIdx = 0;
    const pads = [0xec, 0x11];
    while (codewords.length < capacityBytes) {
        codewords.push(pads[padIdx % 2]);
        padIdx++;
    }

    return new Uint8Array(codewords);
}

function interleaveBlocks(dataCodewords, version) {
    const spec = VERSION_SPECS[version];
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;

    for (let i = 0; i < spec.g1b; i++) {
        const blk = dataCodewords.slice(offset, offset + spec.g1d);
        offset += spec.g1d;
        dataBlocks.push(blk);
        ecBlocks.push(rsComputeECC(blk, spec.ec));
    }
    for (let i = 0; i < spec.g2b; i++) {
        const blk = dataCodewords.slice(offset, offset + spec.g2d);
        offset += spec.g2d;
        dataBlocks.push(blk);
        ecBlocks.push(rsComputeECC(blk, spec.ec));
    }

    const result = [];
    const maxDataLen = Math.max(spec.g1d, spec.g2d);
    for (let i = 0; i < maxDataLen; i++) {
        for (const blk of dataBlocks) {
            if (i < blk.length) result.push(blk[i]);
        }
    }
    for (let i = 0; i < spec.ec; i++) {
        for (const blk of ecBlocks) {
            if (i < blk.length) result.push(blk[i]);
        }
    }
    return result;
}

function createMatrix(size) {
    const modules = Array.from({ length: size }, () => new Uint8Array(size));
    const isFunction = Array.from({ length: size }, () => new Uint8Array(size));
    return { modules, isFunction, size };
}

function setFunctionModule(mat, r, c, dark) {
    if (r < 0 || c < 0 || r >= mat.size || c >= mat.size) return;
    mat.modules[r][c] = dark ? 1 : 0;
    mat.isFunction[r][c] = 1;
}

function drawFinderPattern(mat, topR, leftC) {
    for (let r = -1; r <= 7; r++) {
        for (let c = -1; c <= 7; c++) {
            const rr = topR + r;
            const cc = leftC + c;
            if (rr < 0 || cc < 0 || rr >= mat.size || cc >= mat.size) continue;
            const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
            const onBorder = r === 0 || r === 6 || c === 0 || c === 6;
            const inCenter = r >= 2 && r <= 4 && c >= 2 && c <= 4;
            setFunctionModule(mat, rr, cc, inOuter && (onBorder || inCenter));
        }
    }
}

function drawAlignmentPattern(mat, centerR, centerC) {
    for (let r = -2; r <= 2; r++) {
        for (let c = -2; c <= 2; c++) {
            const dist = Math.max(Math.abs(r), Math.abs(c));
            setFunctionModule(mat, centerR + r, centerC + c, dist !== 1);
        }
    }
}

function placeFunctionPatterns(mat, version) {
    const n = mat.size;
    // Finder patterns + separators
    drawFinderPattern(mat, 0, 0);
    drawFinderPattern(mat, 0, n - 7);
    drawFinderPattern(mat, n - 7, 0);

    // Timing patterns
    for (let i = 8; i < n - 8; i++) {
        const dark = i % 2 === 0;
        if (!mat.isFunction[6][i]) setFunctionModule(mat, 6, i, dark);
        if (!mat.isFunction[i][6]) setFunctionModule(mat, i, 6, dark);
    }

    // Alignment patterns (V2+)
    const coords = VERSION_SPECS[version].align;
    for (const r of coords) {
        for (const c of coords) {
            // Skip if overlapping any finder pattern
            if ((r <= 8 && c <= 8) || (r <= 8 && c >= n - 9) || (r >= n - 9 && c <= 8)) continue;
            drawAlignmentPattern(mat, r, c);
        }
    }

    // Reserve format information areas (filled later)
    for (let i = 0; i < 9; i++) {
        if (i !== 6) {
            setFunctionModule(mat, 8, i, false);
            setFunctionModule(mat, i, 8, false);
        }
    }
    for (let i = 0; i < 8; i++) {
        setFunctionModule(mat, 8, n - 1 - i, false);
        setFunctionModule(mat, n - 1 - i, 8, false);
    }
    // Dark module
    setFunctionModule(mat, 4 * version + 9, 8, true);
}

function placeDataBits(mat, codewords) {
    const n = mat.size;
    const totalBits = codewords.length * 8;
    let bitIdx = 0;
    let up = true;

    for (let col = n - 1; col >= 1; col -= 2) {
        if (col === 6) col--; // Skip vertical timing column
        for (let step = 0; step < n; step++) {
            const row = up ? n - 1 - step : step;
            for (let dx = 0; dx < 2; dx++) {
                const c = col - dx;
                if (!mat.isFunction[row][c]) {
                    let dark = false;
                    if (bitIdx < totalBits) {
                        dark = ((codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1) === 1;
                        bitIdx++;
                    }
                    mat.modules[row][c] = dark ? 1 : 0;
                }
            }
        }
        up = !up;
    }
}

function maskBit(mask, r, c) {
    switch (mask) {
        case 0: return (r + c) % 2 === 0;
        case 1: return r % 2 === 0;
        case 2: return c % 3 === 0;
        case 3: return (r + c) % 3 === 0;
        case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
        case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
        case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
        case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
        default: return false;
    }
}

function computeFormatBits(eccLevelBits, mask) {
    // ECC M = 0b00
    const data = (eccLevelBits << 3) | mask;
    let rem = data << 10;
    const poly = 0x537;
    for (let i = 14; i >= 10; i--) {
        if ((rem >> i) & 1) {
            rem ^= poly << (i - 10);
        }
    }
    return ((data << 10) | rem) ^ 0x5412;
}

function drawFormatInfo(mat, mask) {
    const n = mat.size;
    // ECC Level M indicator = 00 (binary)
    const fmt = computeFormatBits(0b00, mask);
    const bit = (i) => ((fmt >> i) & 1) === 1;

    // Top-left around finder
    const tlCoords = [
        [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
        [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
    ];
    for (let i = 0; i < 15; i++) {
        // Bit 14 is placed first at [8, 0]
        const dark = bit(14 - i);
        mat.modules[tlCoords[i][0]][tlCoords[i][1]] = dark ? 1 : 0;
    }

    // Bottom-left vertical (bits 14..8) & top-right horizontal (bits 7..0)
    for (let i = 0; i < 7; i++) {
        mat.modules[n - 1 - i][8] = bit(14 - i) ? 1 : 0;
    }
    for (let i = 0; i < 8; i++) {
        mat.modules[8][n - 8 + i] = bit(7 - i) ? 1 : 0;
    }
}

function applyMask(baseMat, mask) {
    const n = baseMat.size;
    const mat = createMatrix(n);
    for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
            mat.isFunction[r][c] = baseMat.isFunction[r][c];
            let v = baseMat.modules[r][c];
            if (!baseMat.isFunction[r][c] && maskBit(mask, r, c)) {
                v ^= 1;
            }
            mat.modules[r][c] = v;
        }
    }
    drawFormatInfo(mat, mask);
    return mat;
}

function computePenalty(mat) {
    const n = mat.size;
    const m = mat.modules;
    let penalty = 0;

    // Rule 1: runs of 5+ same color in rows and columns
    for (let r = 0; r < n; r++) {
        let run = 1;
        for (let c = 1; c < n; c++) {
            if (m[r][c] === m[r][c - 1]) {
                run++;
                if (run === 5) penalty += 3;
                else if (run > 5) penalty += 1;
            } else {
                run = 1;
            }
        }
    }
    for (let c = 0; c < n; c++) {
        let run = 1;
        for (let r = 1; r < n; r++) {
            if (m[r][c] === m[r - 1][c]) {
                run++;
                if (run === 5) penalty += 3;
                else if (run > 5) penalty += 1;
            } else {
                run = 1;
            }
        }
    }

    // Rule 2: 2x2 blocks of same color
    for (let r = 0; r < n - 1; r++) {
        for (let c = 0; c < n - 1; c++) {
            const v = m[r][c];
            if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) {
                penalty += 3;
            }
        }
    }

    // Rule 3: finder-like patterns 10111010000 or 00001011101
    const pat1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    const pat2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    for (let r = 0; r < n; r++) {
        for (let c = 0; c <= n - 11; c++) {
            let m1 = true, m2 = true;
            for (let k = 0; k < 11; k++) {
                if (m[r][c + k] !== pat1[k]) m1 = false;
                if (m[r][c + k] !== pat2[k]) m2 = false;
            }
            if (m1 || m2) penalty += 40;
        }
    }
    for (let c = 0; c < n; c++) {
        for (let r = 0; r <= n - 11; r++) {
            let m1 = true, m2 = true;
            for (let k = 0; k < 11; k++) {
                if (m[r + k][c] !== pat1[k]) m1 = false;
                if (m[r + k][c] !== pat2[k]) m2 = false;
            }
            if (m1 || m2) penalty += 40;
        }
    }

    // Rule 4: balance of dark vs light modules
    let darkCount = 0;
    for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
            if (m[r][c]) darkCount++;
        }
    }
    const pct = (darkCount * 100) / (n * n);
    const k = Math.floor(Math.abs(pct - 50) / 5);
    penalty += k * 10;

    return penalty;
}

function encodeQrMatrix(text) {
    const bytes = Buffer.from(String(text), 'utf8');
    const version = chooseVersion(bytes.length);
    const data = encodeDataCodewords(bytes, version);
    const interleaved = interleaveBlocks(data, version);

    const size = 17 + version * 4;
    const baseMat = createMatrix(size);
    placeFunctionPatterns(baseMat, version);
    placeDataBits(baseMat, interleaved);

    let bestMat = null;
    let bestPenalty = Infinity;
    for (let mask = 0; mask < 8; mask++) {
        const candidate = applyMask(baseMat, mask);
        const pen = computePenalty(candidate);
        if (pen < bestPenalty) {
            bestPenalty = pen;
            bestMat = candidate;
        }
    }
    return bestMat;
}

function generateQrSvg(text, options = {}) {
    const quietZone = options.margin !== undefined ? options.margin : 4;
    const fg = options.color || '#111827';
    const bg = options.background || '#ffffff';
    const sizeAttr = options.size ? ` width="${options.size}" height="${options.size}"` : '';

    const mat = encodeQrMatrix(text);
    const total = mat.size + quietZone * 2;
    const parts = [];
    for (let r = 0; r < mat.size; r++) {
        for (let c = 0; c < mat.size; c++) {
            if (mat.modules[r][c]) {
                parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
            }
        }
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"${sizeAttr}><rect width="${total}" height="${total}" fill="${bg}"/><path d="${parts.join('')}" fill="${fg}"/></svg>`;
}

module.exports = { generateQrSvg, encodeQrMatrix };
