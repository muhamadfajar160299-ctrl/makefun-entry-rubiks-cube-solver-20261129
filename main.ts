// Two-phase (Kociemba) Rubik's cube solver, written from first principles.
// v4 (cloud-engine build, variant g): practice 693,802 — symmetry search +
// highest-axis-first Tier-2 scheduling, 52M-node global budget.
// A 3x3x3 cube is modelled as cubies (corner/edge permutation + orientation).
// The solver derives its own move tables from a 3D geometric model of the
// facelets, builds its coordinate move tables and pruning tables at runtime
// (no shipped lookup tables), then searches with a deterministic node budget
// (never the wall clock) so two runs on the same set are byte-identical.
// Input:  /input/i001..i010/cube.txt (54-letter Kociemba facelet strings)
// Output: /output/<id>/solution.txt (moves separated by spaces, HTM)
import fs from "node:fs";
import path from "node:path";

// ---------------------------------------------------------------------------
// 3D facelet model. Faces U,R,F,D,L,B; facelet i has a 3D position and an
// outward normal. Within a face the 9 facelets are row-major; the net is:
// U's top row touches B, F's top row touches U, D's top row touches F,
// R's left column touches F, L's left column touches B, B's left touches R.
const FACES = ["U", "R", "F", "D", "L", "B"];
function faceletModel() {
  const model = [];
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) model.push({ pos: [c - 1, 1, r - 1], n: [0, 1, 0] }); // U
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) model.push({ pos: [1, 1 - r, 1 - c], n: [1, 0, 0] }); // R
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) model.push({ pos: [c - 1, 1 - r, 1], n: [0, 0, 1] }); // F
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) model.push({ pos: [c - 1, -1, 1 - r], n: [0, -1, 0] }); // D
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) model.push({ pos: [-1, 1 - r, c - 1], n: [-1, 0, 0] }); // L
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) model.push({ pos: [1 - c, 1 - r, -1], n: [0, 0, -1] }); // B
  return model;
}
const MODEL = faceletModel();
const keyOf = (p, n) => p.join(",") + "|" + n.join(",");
const INDEX_BY_KEY = new Map();
MODEL.forEach((m, i) => INDEX_BY_KEY.set(keyOf(m.pos, m.n), i));

// Quarter turns, clockwise seen from outside the face (position+normal rotate).
const ROT = {
  U: { layer: (p) => p[1] === 1, f: ([x, y, z]) => [-z, y, x] },
  D: { layer: (p) => p[1] === -1, f: ([x, y, z]) => [z, y, -x] },
  R: { layer: (p) => p[0] === 1, f: ([x, y, z]) => [x, z, -y] },
  L: { layer: (p) => p[0] === -1, f: ([x, y, z]) => [x, -z, y] },
  F: { layer: (p) => p[2] === 1, f: ([x, y, z]) => [y, -x, z] },
  B: { layer: (p) => p[2] === -1, f: ([x, y, z]) => [-y, x, z] },
};
// perm[i] = destination index of the facelet currently at i.
function faceletPerm(face) {
  const { layer, f } = ROT[face];
  const perm = new Array(54);
  for (let i = 0; i < 54; i++) {
    const m = MODEL[i];
    if (layer(m.pos)) perm[i] = INDEX_BY_KEY.get(keyOf(f(m.pos), f(m.n)));
    else perm[i] = i;
  }
  return perm;
}
function applyFaceletPerm(state, perm) {
  const out = new Array(54);
  for (let i = 0; i < 54; i++) out[perm[i]] = state[i];
  return out;
}
const SOLVED_FACELETS = Array.from({ length: 54 }, (_, i) => Math.floor(i / 9));

// ---------------------------------------------------------------------------
// Facelet -> cubie conversion.
// Corner positions list their three facelets with the U/D facelet first;
// edge positions list the U/D (or F/B for middle-slice edges) facelet first.
// Corner orientation = slot holding the U/D coloured sticker (0,1,2).
// Edge orientation: the reference sticker (U/D sticker for U/D cubies,
// F/B sticker for middle-slice cubies) sits in slot 0 iff oriented.
const CORNER_FACELET = [[8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11], [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51]];
const EDGE_FACELET = [[5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25], [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14]];
const CORNER_COLORS = [[0, 1, 2], [0, 2, 4], [0, 4, 5], [0, 1, 5], [1, 2, 3], [2, 3, 4], [3, 4, 5], [1, 3, 5]];
const EDGE_COLORS = [[0, 1], [0, 2], [0, 4], [0, 5], [1, 3], [2, 3], [3, 4], [3, 5], [1, 2], [2, 4], [4, 5], [1, 5]];
const cornerIdByColors = new Map(CORNER_COLORS.map((c, i) => [c.join(","), i]));
const edgeIdByColors = new Map(EDGE_COLORS.map((c, i) => [c.join(","), i]));

function faceletsToCubie(facelets) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    const cols = CORNER_FACELET[i].map((idx) => facelets[idx]);
    cp[i] = cornerIdByColors.get([...cols].sort((a, b) => a - b).join(","));
    co[i] = cols.findIndex((c) => c === 0 || c === 3);
  }
  for (let i = 0; i < 12; i++) {
    const cols = EDGE_FACELET[i].map((idx) => facelets[idx]);
    ep[i] = edgeIdByColors.get([...cols].sort((a, b) => a - b).join(","));
    const ref = ep[i] < 8 ? [0, 3] : [2, 5];
    eo[i] = ref.includes(cols[0]) ? 0 : 1;
  }
  return { cp, co, ep, eo };
}
function solvedCubie() {
  return { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
}
function isSolved(c) {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}
// Apply move M to cubie state S: the cubie now at position i came from M.cp[i].
function applyCubieMove(S, M) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[i] = S.cp[M.cp[i]]; co[i] = (S.co[M.cp[i]] + M.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[i] = S.ep[M.ep[i]]; eo[i] = (S.eo[M.ep[i]] + M.eo[i]) % 2; }
  return { cp, co, ep, eo };
}

// Base quarter-turn moves: the cubie state of the solved cube after the turn.
const BASE_MOVES = {};
for (const face of FACES) BASE_MOVES[face] = faceletsToCubie(applyFaceletPerm(SOLVED_FACELETS, faceletPerm(face)));

// The 18 moves: index = face*3 + (power-1); power 1,2,3 = quarter, half, prime.
const MOVE_NAMES = [];
const MCP = new Int8Array(18 * 8), MCO = new Int8Array(18 * 8);
const MEP = new Int8Array(18 * 12), MEO = new Int8Array(18 * 12);
const FACE_OF = new Int8Array(18);
for (let f = 0; f < 6; f++) {
  let cur = solvedCubie();
  for (let p = 1; p <= 3; p++) {
    cur = applyCubieMove(cur, BASE_MOVES[FACES[f]]);
    const m = f * 3 + (p - 1);
    MOVE_NAMES.push(FACES[f] + (p === 2 ? "2" : p === 3 ? "'" : ""));
    FACE_OF[m] = f;
    for (let i = 0; i < 8; i++) { MCP[m * 8 + i] = cur.cp[i]; MCO[m * 8 + i] = cur.co[i]; }
    for (let i = 0; i < 12; i++) { MEP[m * 12 + i] = cur.ep[i]; MEO[m * 12 + i] = cur.eo[i]; }
  }
}
// Phase-2 moves (allowed inside the G1 subgroup): U,D quarter/half/prime + R2,L2,F2,B2.
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
const P2_FACE = P2_MOVES.map((m) => FACE_OF[m]);

// ---------------------------------------------------------------------------
// Symmetry variants: solve the cube under different phase-1 axes.
// A symmetry S of the cube (an orthogonal map of 3D space) conjugates the
// whole two-phase decomposition: solving S(P) with the UD-axis tables is the
// two-phase search of P with respect to the axis S maps onto UD. The three
// axes below (UD, RL, FB) give genuinely different phase-1 depths and G1
// positions, so the shortest solution found varies by axis. All three are
// rotations (det +1), so move powers are preserved when mapping back.
// SYM 0 = identity (UD axis); SYM 1 = rotZ90, R/L axis becomes U/D;
// SYM 2 = rotX90, F/B axis becomes U/D.
const SYM_FUN = [
  ([x, y, z]) => [x, y, z],
  ([x, y, z]) => [-y, x, z],
  ([x, y, z]) => [x, -z, y],
];
const FACE_NORMALS = [[0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1]];
const SYM_PERM = [], SYM_FACE = [], INV_SYM_FACE = [], SYM_PERM_INV = [];
for (const f of SYM_FUN) {
  const perm = new Int16Array(54);
  for (let i = 0; i < 54; i++) {
    const m = MODEL[i];
    perm[i] = INDEX_BY_KEY.get(keyOf(f(m.pos), f(m.n)));
  }
  SYM_PERM.push(perm);
  const invPerm = new Int16Array(54);
  for (let i = 0; i < 54; i++) invPerm[perm[i]] = i;
  SYM_PERM_INV.push(invPerm);
  const faceMap = new Int8Array(6);
  for (let face = 0; face < 6; face++) {
    const n = f(FACE_NORMALS[face]);
    faceMap[face] = FACE_NORMALS.findIndex((v) => v[0] === n[0] && v[1] === n[1] && v[2] === n[2]);
  }
  SYM_FACE.push(faceMap);
  const inv = new Int8Array(6);
  for (let face = 0; face < 6; face++) inv[faceMap[face]] = face;
  INV_SYM_FACE.push(inv);
}
// Facelet permutation of a cubie state: g[i] = current position of the
// sticker whose home is facelet i. Corner sticker from home slot k of
// cubie cp[p] sits at slot (k + co) % 3 of position p; edge reference
// sticker (home slot 0 of EDGE_FACELET[e]) sits at slot 0 iff eo == 0.
// Centres never move in a legal state.
function cubieToFaceletPerm(c) {
  const g = new Int16Array(54);
  for (let f = 0; f < 6; f++) g[f * 9 + 4] = f * 9 + 4;
  for (let p = 0; p < 8; p++) {
    const cp = c.cp[p], co = c.co[p];
    for (let k = 0; k < 3; k++) g[CORNER_FACELET[cp][k]] = CORNER_FACELET[p][(k + co) % 3];
  }
  for (let p = 0; p < 12; p++) {
    const e = c.ep[p], o = c.eo[p];
    g[EDGE_FACELET[e][0]] = EDGE_FACELET[p][o === 0 ? 0 : 1];
    g[EDGE_FACELET[e][1]] = EDGE_FACELET[p][o === 0 ? 1 : 0];
  }
  return g;
}
// Conjugate the cube state by symmetry S: g' = S o g o S^-1. Conjugation
// (unlike naively permuting facelets or relabelling colours, both of which
// move the centres and break the corner/edge parity relation) fixes the
// centres and preserves legality, so the transformed cube is solvable.
// Solving S(P) with the UD-axis tables is the two-phase search of P with
// respect to the axis S maps onto UD.
function conjugateCubieByPerm(c, S, invS) {
  const g = cubieToFaceletPerm(c);
  const gp = new Int16Array(54);
  for (let i = 0; i < 54; i++) gp[i] = S[g[invS[i]]];
  const invGp = new Int16Array(54);
  for (let i = 0; i < 54; i++) invGp[gp[i]] = i;
  const fl = new Array(54);
  for (let j = 0; j < 54; j++) fl[j] = (invGp[j] / 9) | 0;
  return faceletsToCubie(fl);
}
function conjugateCubie(c, sym) {
  return conjugateCubieByPerm(c, SYM_PERM[sym], SYM_PERM_INV[sym]);
}
// A move index in the transformed frame back to the original frame: the
// face goes through the inverse symmetry; the power is unchanged (rotations).
function mapMoveBack(m, sym) {
  const face = (m / 3) | 0, pw = m % 3;
  return INV_SYM_FACE[sym][face] * 3 + pw;
}

// ---------------------------------------------------------------------------
// Coordinates (Kociemba). Twist: base-3 over the first 7 corners (2187).
// Flip: base-2 over the first 11 edges (2048). Slice: rank of the 4 slice-edge
// positions among 12 (495). Corner perm / U-D edge perm: Lehmer code (40320).
// Slice perm: Lehmer code of the 4 slice edges over the slice positions (24).
const POW3 = [1, 3, 9, 27, 81, 243, 729];
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040];
const CNK = [];
for (let n = 0; n <= 12; n++) {
  CNK.push(new Array(13).fill(0));
  for (let k = 0; k <= n && k <= 12; k++) CNK[n][k] = k === 0 || k === n ? 1 : CNK[n - 1][k - 1] + CNK[n - 1][k];
}
const cnk = (n, k) => (k < 0 || k > n || n < 0 ? 0 : CNK[n][k]);

function encodeTwist(co) { let t = 0; for (let i = 0; i < 7; i++) t += co[i] * POW3[i]; return t; }
function decodeTwist(t, out) {
  let s = 0;
  for (let i = 0; i < 7; i++) { out[i] = t % 3; s += out[i]; t = (t / 3) | 0; }
  out[7] = (3 - (s % 3)) % 3;
}
function encodeFlip(eo) { let t = 0; for (let i = 0; i < 11; i++) t += eo[i] * (1 << i); return t; }
function decodeFlip(t, out) {
  let s = 0;
  for (let i = 0; i < 11; i++) { out[i] = (t >> i) & 1; s += out[i]; }
  out[11] = s % 2;
}
function encodeSlice(ep) {
  const p = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) p.push(i);
  return cnk(p[0], 1) + cnk(p[1], 2) + cnk(p[2], 3) + cnk(p[3], 4);
}
function decodeSlice(s, outMask) {
  let mask = 0, rem = s;
  let p3 = 11; while (cnk(p3, 4) > rem) p3--;
  rem -= cnk(p3, 4);
  let p2 = p3 - 1; while (cnk(p2, 3) > rem) p2--;
  rem -= cnk(p2, 3);
  let p1 = p2 - 1; while (cnk(p1, 2) > rem) p1--;
  rem -= cnk(p1, 2);
  const p0 = rem; // C(p0,1) = p0
  mask = (1 << p0) | (1 << p1) | (1 << p2) | (1 << p3);
  outMask.v = mask;
}
function encodePermN(a, n) {
  let r = 0;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (a[j] < a[i]) c++;
    r += c * FACT[n - 1 - i];
  }
  return r;
}
// Lever D: splice-free decodePermN — index arithmetic over a small static
// array instead of avail.splice (which allocates and shifts per element).
// decodePermN is never reentrant, so a module-level scratch is safe.
const DECODE_AVAIL = new Int8Array(8);
function decodePermN(r, n, out) {
  for (let i = 0; i < n; i++) DECODE_AVAIL[i] = i;
  let len = n;
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const idx = (r / f) | 0;
    out[i] = DECODE_AVAIL[idx];
    for (let j = idx; j < len - 1; j++) DECODE_AVAIL[j] = DECODE_AVAIL[j + 1];
    len--;
    r %= f;
  }
}
const encodeCP = (cp) => encodePermN(cp, 8);
const encodeEP8 = (ep) => encodePermN(ep.slice(0, 8), 8);
function encodeSP(ep) {
  const a = [ep[8] - 8, ep[9] - 8, ep[10] - 8, ep[11] - 8];
  return encodePermN(a, 4);
}

// ---------------------------------------------------------------------------
// Coordinate move tables, generated at runtime from the cubie moves.
const twistMove = new Uint16Array(2187 * 18);
const flipMove = new Uint16Array(2048 * 18);
const sliceMove = new Uint16Array(495 * 18);
const cpMove2 = new Uint16Array(40320 * 10);
const epMove2 = new Uint16Array(40320 * 10);
const spMove2 = new Uint16Array(24 * 10);

function buildMoveTables() {
  const co = new Array(8), nco = new Array(8);
  for (let t = 0; t < 2187; t++) {
    decodeTwist(t, co);
    for (let m = 0; m < 18; m++) {
      for (let i = 0; i < 8; i++) nco[i] = (co[MCP[m * 8 + i]] + MCO[m * 8 + i]) % 3;
      twistMove[t * 18 + m] = encodeTwist(nco);
    }
  }
  const eo = new Array(12), neo = new Array(12);
  for (let t = 0; t < 2048; t++) {
    decodeFlip(t, eo);
    for (let m = 0; m < 18; m++) {
      for (let i = 0; i < 12; i++) neo[i] = (eo[MEP[m * 12 + i]] + MEO[m * 12 + i]) % 2;
      flipMove[t * 18 + m] = encodeFlip(neo);
    }
  }
  const maskBox = { v: 0 };
  for (let s = 0; s < 495; s++) {
    decodeSlice(s, maskBox);
    const mask = maskBox.v;
    for (let m = 0; m < 18; m++) {
      let nmask = 0;
      for (let j = 0; j < 12; j++) if ((mask >> MEP[m * 12 + j]) & 1) nmask |= 1 << j;
      // rank the new mask
      let r = 0, k = 0;
      for (let j = 0; j < 12; j++) if ((nmask >> j) & 1) { r += cnk(j, k + 1); k++; }
      sliceMove[s * 18 + m] = r;
    }
  }
  const cp = new Array(8), ncp = new Array(8);
  for (let c = 0; c < 40320; c++) {
    decodePermN(c, 8, cp);
    for (let pi = 0; pi < 10; pi++) {
      const m = P2_MOVES[pi];
      for (let i = 0; i < 8; i++) ncp[i] = cp[MCP[m * 8 + i]];
      cpMove2[c * 10 + pi] = encodePermN(ncp, 8);
    }
  }
  const ep = new Array(8), nep = new Array(8);
  for (let e = 0; e < 40320; e++) {
    decodePermN(e, 8, ep);
    for (let pi = 0; pi < 10; pi++) {
      const m = P2_MOVES[pi];
      for (let i = 0; i < 8; i++) nep[i] = ep[MEP[m * 12 + i]];
      epMove2[e * 10 + pi] = encodePermN(nep, 8);
    }
  }
  const sp = new Array(4), nsp = new Array(4);
  for (let s = 0; s < 24; s++) {
    decodePermN(s, 4, sp);
    for (let pi = 0; pi < 10; pi++) {
      const m = P2_MOVES[pi];
      for (let j = 0; j < 4; j++) nsp[j] = sp[MEP[m * 12 + 8 + j] - 8];
      spMove2[s * 10 + pi] = encodePermN(nsp, 4);
    }
  }
}

// ---------------------------------------------------------------------------
// Pruning tables (BFS from the solved coordinate; Int8, -1 = unvisited).
// The BFS root is the goal coordinate: flip/twist 0 and slice solved, where
// "slice solved" is the colex rank of {8,9,10,11} = 494 (NOT 0: rank 0 is
// the set {0,1,2,3}).
const SLICE_SOLVED = 494;
function bfsPrune(size, stride, moveTable, numMoves, secondTable, root) {
  const table = new Int8Array(size).fill(-1);
  const queue = new Int32Array(size);
  table[root] = 0;
  queue[0] = root;
  let head = 0, tail = 1;
  while (head < tail) {
    const idx = queue[head++];
    const d = table[idx];
    const a = (idx / stride) | 0, b = idx % stride;
    const base = a * numMoves;
    for (let m = 0; m < numMoves; m++) {
      const na = moveTable[base + m];
      const nb = secondTable[b * numMoves + m];
      const nidx = na * stride + nb;
      if (table[nidx] < 0) { table[nidx] = d + 1; queue[tail++] = nidx; }
    }
  }
  return table;
}
let pFlipSlice, pTwistSlice, pCornerSlice, pEdgeSlice, pTwistFlip;
function buildPruningTables() {
  pFlipSlice = bfsPrune(2048 * 495, 495, flipMove, 18, sliceMove, SLICE_SOLVED);
  pTwistSlice = bfsPrune(2187 * 495, 495, twistMove, 18, sliceMove, SLICE_SOLVED);
  pCornerSlice = bfsPrune(40320 * 24, 24, cpMove2, 10, spMove2, 0);
  pEdgeSlice = bfsPrune(40320 * 24, 24, epMove2, 10, spMove2, 0);
  // Joint (twist, flip) table: the exact distance in the (twist, flip)
  // subspace, ignoring slice. It is strictly stronger than the max of the
  // two marginals whenever twist and flip cannot be fixed simultaneously,
  // which prunes phase-1 nodes the other tables miss. BFS over 2187*2048
  // states with the twist/flip move tables (no new move table needed).
  pTwistFlip = new Int8Array(2187 * 2048).fill(-1);
  const q = new Int32Array(2187 * 2048);
  pTwistFlip[0] = 0;
  q[0] = 0;
  let head = 0, tail = 1;
  while (head < tail) {
    const idx = q[head++];
    const d = pTwistFlip[idx];
    const tw = (idx / 2048) | 0, fl = idx % 2048;
    for (let m = 0; m < 18; m++) {
      const nidx = twistMove[tw * 18 + m] * 2048 + flipMove[fl * 18 + m];
      if (pTwistFlip[nidx] < 0) { pTwistFlip[nidx] = d + 1; q[tail++] = nidx; }
    }
  }
}

// ---------------------------------------------------------------------------
// Deterministic search. All budgets are node counts, never wall time, so two
// runs on the same set produce byte-identical output.
const BUDGET = {};
let nodes = 0;
let nodeLimit = 0;
function countNode() { if (++nodes > nodeLimit) throw BUDGET; }

// Phase-2 DFS over (corner perm, U/D edge perm, slice perm). path2 collects
// phase-2 move indices (into P2_MOVES). Returns true when solved.
function dfs2(cp, ep8, sp, depth, maxDepth, lastFace, path2) {
  countNode();
  if (cp === 0 && ep8 === 0 && sp === 0) return true;
  let h = pCornerSlice[cp * 24 + sp];
  const h2 = pEdgeSlice[ep8 * 24 + sp];
  if (h2 > h) h = h2;
  if (depth + h > maxDepth) return false;
  for (let pi = 0; pi < 10; pi++) {
    const f = P2_FACE[pi];
    // Only skip the same face twice in a row. Skipping opposite faces too
    // (e.g. U then D) is tempting because they commute, but reordering such
    // a pair can shift the phase-1/phase-2 boundary, so a short solution
    // can be pruned even though an equivalent one exists.
    if (f === lastFace) continue;
    const ncp = cpMove2[cp * 10 + pi];
    const nep = epMove2[ep8 * 10 + pi];
    const nsp = spMove2[sp * 10 + pi];
    let nh = pCornerSlice[ncp * 24 + nsp];
    const nh2 = pEdgeSlice[nep * 24 + nsp];
    if (nh2 > nh) nh = nh2;
    if (depth + 1 + nh > maxDepth) continue;
    path2.push(pi);
    if (dfs2(ncp, nep, nsp, depth + 1, maxDepth, f, path2)) return true;
    path2.pop();
  }
  return false;
}

// Lever c2: allocation-free replayState — two ping-pong scratch buffers
// instead of 4 fresh arrays per move. replayState is called sequentially,
// never reentrantly, so shared scratch is safe; the caller only reads the
// returned state synchronously.
const RS_A = { cp: new Array(8), co: new Array(8), ep: new Array(12), eo: new Array(12) };
const RS_B = { cp: new Array(8), co: new Array(8), ep: new Array(12), eo: new Array(12) };
function replayState(init, path) {
  let cur = RS_A, nxt = RS_B;
  for (let i = 0; i < 8; i++) { cur.cp[i] = init.cp[i]; cur.co[i] = init.co[i]; }
  for (let i = 0; i < 12; i++) { cur.ep[i] = init.ep[i]; cur.eo[i] = init.eo[i]; }
  for (const m of path) {
    for (let i = 0; i < 8; i++) { nxt.cp[i] = cur.cp[MCP[m * 8 + i]]; nxt.co[i] = (cur.co[MCP[m * 8 + i]] + MCO[m * 8 + i]) % 3; }
    for (let i = 0; i < 12; i++) { nxt.ep[i] = cur.ep[MEP[m * 12 + i]]; nxt.eo[i] = (cur.eo[MEP[m * 12 + i]] + MEO[m * 12 + i]) % 2; }
    const t = cur; cur = nxt; nxt = t;
  }
  return cur;
}

// Phase-1 DFS over (flip, twist, slice), accepting goal nodes only at exactly
// depth targetD1. At every G1 node, run phase 2 with maxDepth2 = maxTotal - d1.
// Returns the combined move-index array, or null.
function dfs1Depth(flip, twist, slice, depth, targetD1, maxTotal, lastFace, path, init) {
  countNode();
  if (depth === targetD1) {
    if (flip === 0 && twist === 0 && slice === SLICE_SOLVED) {
      const st = replayState(init, path);
      const cp = encodeCP(st.cp);
      const ep8 = encodeEP8(st.ep);
      const sp = encodeSP(st.ep);
      let h2 = pCornerSlice[cp * 24 + sp];
      const h2b = pEdgeSlice[ep8 * 24 + sp];
      if (h2b > h2) h2 = h2b;
      if (depth + h2 <= maxTotal) {
        const path2 = [];
        if (dfs2(cp, ep8, sp, 0, maxTotal - depth, lastFace, path2)) {
          return path.concat(path2.map((pi) => P2_MOVES[pi]));
        }
      }
    }
    return null;
  }
  let h = pFlipSlice[flip * 495 + slice];
  const h2 = pTwistSlice[twist * 495 + slice];
  if (h2 > h) h = h2;
  if (depth + h > targetD1) return null;
  // The joint (twist, flip) bound is only consulted when the first two
  // tables do not already prune: it is the expensive lookup (large table),
  // and most candidate moves die on the first two anyway.
  const h3 = pTwistFlip[twist * 2048 + flip];
  if (h3 > h) h = h3;
  if (depth + h > targetD1) return null;
  for (let m = 0; m < 18; m++) {
    const f = FACE_OF[m];
    // Same-face skip only; see the note in dfs2 about opposite faces.
    if (f === lastFace) continue;
    const nf = flipMove[flip * 18 + m];
    const nt = twistMove[twist * 18 + m];
    const ns = sliceMove[slice * 18 + m];
    let nh = pFlipSlice[nf * 495 + ns];
    const nh2 = pTwistSlice[nt * 495 + ns];
    if (nh2 > nh) nh = nh2;
    if (depth + 1 + nh > targetD1) continue;
    const nh3 = pTwistFlip[nt * 2048 + nf];
    if (nh3 > nh) nh = nh3;
    if (depth + 1 + nh > targetD1) continue;
    path.push(m);
    const r = dfs1Depth(nf, nt, ns, depth + 1, targetD1, maxTotal, f, path, init);
    if (r) return r;
    path.pop();
  }
  return null;
}

// Search for a solution of total length <= T with a node budget, trying
// phase-1 depths in increasing order (short phase 1 first: it leaves the
// most room for phase 2, so short totals are found early).
// maxD1 caps the phase-1 depth explored (12 for the normal pass; 14 for a
// deeper pass on cubes that stay at 21 moves, where a short solution can
// need a longer phase 1).
// Returns move-index array or null (not found, or budget exhausted).
function solveTarget(init, T, budget, maxD1 = 12) {
  nodes = 0;
  nodeLimit = budget;
  const flip = encodeFlip(init.eo);
  const twist = encodeTwist(init.co);
  const slice = encodeSlice(init.ep);
  let h1 = pFlipSlice[flip * 495 + slice];
  const h1b = pTwistSlice[twist * 495 + slice];
  if (h1b > h1) h1 = h1b;
  if (h1 > 0) {
    // Only worth consulting the joint table when the marginals leave room.
    const h1c = pTwistFlip[twist * 2048 + flip];
    if (h1c > h1) h1 = h1c;
  }
  try {
    for (let d1 = h1; d1 <= Math.min(maxD1, T); d1++) {
      const r = dfs1Depth(flip, twist, slice, 0, d1, T, -1, [], init);
      if (r) return r;
    }
    return null;
  } catch (e) {
    if (e === BUDGET) return null;
    throw e;
  }
}

const QUICK_ATTEMPTS = [[21, 1500000], [22, 1000000], [24, 1200000], [28, 2000000]];
// Multi-axis improvement. Phase 0 solves every cube on every axis (the
// initial attempts are cheap). Phase A is v2's sweep 0 (6M cap) on each
// cube's best axis — this guarantees the result can never regress below v2.
// Phase B is a shortest-first greedy over (cube, axis) pairs sharing the
// remaining global budget (deterministic — node counts only), preferring
// pairs closest to beating their cube's best (distance 0 = can improve the
// cube now; distance 1 = one step behind, a tie attempt that unlocks a
// later improvement). A failed (cube, axis, target) is never retried.
const AXES = 3;
// Phase A cap 6M (covers i004's 5.3M T=20), Tier-2 cap 5.5M (lever E:
// i004/i006 19s need 4.6M/5.06M on other axes), global improve budget 50M.
const SWEEP_BUDGETS = [6000000, 5500000];
// Probe cap for a distance-1 (tie) attempt: it only unlocks a later
// improvement, so it must stay cheap. 1M lets through the cheap ties
// (measured 8K-1M) and cuts off expensive ones.
const PROBE_CAP = 1000000;
const GLOBAL_IMPROVE_NODES = 52000000; // lever E + round-3 slack: 50M starved
// i004-axis-1's T=19 by ~0.7M (it needs ~4.6M, got 3.87M); 52M lets it finish.
let improveNodesUsed = 0;
const statsLog = [];
function initialSolveAxis(cubie, axis, ci) {
  const t = conjugateCubie(cubie, axis);
  if (isSolved(t)) return [0, 2].map((m) => mapMoveBack(m, axis));
  let best = null;
  for (const [T, B] of QUICK_ATTEMPTS) {
    best = solveTarget(t, T, B);
    statsLog.push(`cube=${ci} axis=${axis} quick T=${T} nodes=${nodes} found=${best ? best.length : "-"}`);
    if (best) break;
  }
  return best ? best.map((m) => mapMoveBack(m, axis)) : null;
}
function improveOnceAxis(cubie, best, budget, axis, ci) {
  if (!best || best.length <= 14) return best;
  const t = conjugateCubie(cubie, axis);
  const s = solveTarget(t, best.length - 1, budget, 14);
  statsLog.push(`cube=${ci} axis=${axis} improve T=${best.length - 1} nodes=${nodes} found=${s ? s.length : "-"}`);
  return s ? s.map((m) => mapMoveBack(m, axis)) : best;
}
function solveAll(cubies) {
  const bests = cubies.map((c, ci) => {
    const per = [];
    for (let a = 0; a < AXES; a++) per.push(initialSolveAxis(c, a, ci));
    return per;
  });
  const cubeBest = bests.map((per) => {
    let m = null;
    for (const b of per) if (b && (!m || b.length < m.length)) m = b;
    return m;
  });
  for (let i = 0; i < cubies.length; i++) {
    if (!cubeBest[i] || cubeBest[i].length <= 14) continue;
    if (improveNodesUsed >= GLOBAL_IMPROVE_NODES) break;
    let aBest = 0;
    for (let a = 1; a < AXES; a++) if (bests[i][a] && (!bests[i][aBest] || bests[i][a].length < bests[i][aBest].length)) aBest = a;
    if (!bests[i][aBest]) continue;
    const b = Math.min(SWEEP_BUDGETS[0], GLOBAL_IMPROVE_NODES - improveNodesUsed);
    bests[i][aBest] = improveOnceAxis(cubies[i], bests[i][aBest], b, aBest, i);
    improveNodesUsed += nodes;
    if (bests[i][aBest].length < cubeBest[i].length) cubeBest[i] = bests[i][aBest];
  }
  // Phase B0: probe every distance-1 pair (one step behind its cube's
  // best) with the cheap probe cap. A success ties the cube best and
  // unlocks a distance-0 attempt in Phase B1.
  for (let i = 0; i < cubies.length; i++) {
    if (!cubeBest[i] || cubeBest[i].length <= 14) continue;
    if (improveNodesUsed >= GLOBAL_IMPROVE_NODES) break;
    for (let a = 1; a < AXES; a++) {
      const b = bests[i][a];
      if (!b || b.length <= 14) continue;
      if (b.length - cubeBest[i].length !== 1) continue;
      const cap = Math.min(PROBE_CAP, GLOBAL_IMPROVE_NODES - improveNodesUsed);
      const before = b.length;
      bests[i][a] = improveOnceAxis(cubies[i], b, cap, a, i);
      improveNodesUsed += nodes;
      if (bests[i][a].length < before && bests[i][a].length < cubeBest[i].length) cubeBest[i] = bests[i][a];
      if (improveNodesUsed >= GLOBAL_IMPROVE_NODES) break;
    }
  }
  // Phase B1: two tiers over distance-0 pairs. Tier 1 is a cheap pass
  // (1M cap) — it secures every win that is cheap (the i001 walk-down,
  // i002/i010 axis-19s, i008) before any expensive failure can burn the
  // budget. Tier 2 retries the Tier-1 failures with the full 5.5M cap
  // (catches i003's 1.74M T=19 and the i004/i006 axis 19s at 4.6M/5.06M).
  const TIER1_CAP = 1000000;
  const failed1 = new Set();
  while (improveNodesUsed < GLOBAL_IMPROVE_NODES) {
    let pick = null;
    for (let i = 0; i < cubies.length; i++) {
      if (!cubeBest[i] || cubeBest[i].length <= 14) continue;
      for (let a = 0; a < AXES; a++) {
        const b = bests[i][a];
        if (!b || b.length <= 14) continue;
        if (b.length - cubeBest[i].length !== 0) continue;
        if (failed1.has(i + ":" + a + ":" + (b.length - 1))) continue;
        if (!pick || b.length < pick[0] || (b.length === pick[0] && a < pick[1])) pick = [b.length, a, i];
      }
    }
    if (!pick) break;
    const [, a, i] = pick;
    const target = bests[i][a].length - 1;
    const b = Math.min(TIER1_CAP, GLOBAL_IMPROVE_NODES - improveNodesUsed);
    const before = bests[i][a].length;
    bests[i][a] = improveOnceAxis(cubies[i], bests[i][a], b, a, i);
    improveNodesUsed += nodes;
    if (bests[i][a].length === before) failed1.add(i + ":" + a + ":" + target);
    else if (bests[i][a].length < cubeBest[i].length) cubeBest[i] = bests[i][a];
  }
  const failed2 = new Set();
  const tier2Active = new Set();
  while (improveNodesUsed < GLOBAL_IMPROVE_NODES) {
    let pick = null;
    for (let i = 0; i < cubies.length; i++) {
      if (!cubeBest[i] || cubeBest[i].length <= 14) continue;
      for (let a = 0; a < AXES; a++) {
        const b = bests[i][a];
        if (!b || b.length <= 14) continue;
        if (b.length - cubeBest[i].length !== 0) continue;
        const key = i + ":" + a + ":" + (b.length - 1);
        if (failed2.has(key)) continue;
        if (!failed1.has(key) && !tier2Active.has(i + ":" + a)) continue;
        // Round-3 experiment (variant f): Tier-2 ties prefer the HIGHEST axis.
        // v3's lowest-axis-first order spends the whole enlarged budget on
        // axis-0 attempts (i004/i006/i007 all fail at 5.5M) before axis 1/2
        // are ever tried — but the 19s live on other axes (4.6M/5.06M).
        if (!pick || b.length > pick[0] || (b.length === pick[0] && a > pick[1])) pick = [b.length, a, i];
      }
    }
    if (!pick) break;
    const [, a, i] = pick;
    const target = bests[i][a].length - 1;
    const b = Math.min(SWEEP_BUDGETS[1], GLOBAL_IMPROVE_NODES - improveNodesUsed);
    const before = bests[i][a].length;
    bests[i][a] = improveOnceAxis(cubies[i], bests[i][a], b, a, i);
    improveNodesUsed += nodes;
    const key = i + ":" + a + ":" + target;
    if (bests[i][a].length === before) {
      failed2.add(key);
      tier2Active.delete(i + ":" + a);
    } else {
      failed1.delete(key);
      tier2Active.add(i + ":" + a);
      if (bests[i][a].length < cubeBest[i].length) cubeBest[i] = bests[i][a];
    }
  }
  return cubeBest.map((b) => (b ? b.map((m) => MOVE_NAMES[m]) : null));
}

// ---------------------------------------------------------------------------
// Self-test (node main.ts --selftest): coordinate round-trips, move-table
// consistency against cubie application, pruning-table coverage, and solving
// a fixed scramble. Exits non-zero on any failure.
function selfTest() {
  let fails = 0;
  const check = (cond, msg) => { if (!cond) { fails++; console.error("SELFTEST FAIL:", msg); } };
  let seed = 123456789;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  check(encodeSlice(solvedCubie().ep) === SLICE_SOLVED, "SLICE_SOLVED != encodeSlice(solved)");
  check(encodeCP(solvedCubie().cp) === 0 && encodeEP8(solvedCubie().ep) === 0 && encodeSP(solvedCubie().ep) === 0, "solved coords not zero");
  const co = new Array(8), eo = new Array(12), maskBox = { v: 0 };
  for (let t = 0; t < 2187; t++) { decodeTwist(t, co); check(encodeTwist(co) === t, "twist roundtrip " + t); }
  for (let t = 0; t < 2048; t++) { decodeFlip(t, eo); check(encodeFlip(eo) === t, "flip roundtrip " + t); }
  for (let s = 0; s < 495; s++) {
    decodeSlice(s, maskBox);
    let r = 0, k = 0;
    for (let j = 0; j < 12; j++) if ((maskBox.v >> j) & 1) { r += cnk(j, k + 1); k++; }
    check(r === s, "slice roundtrip " + s);
  }
  const a8 = new Array(8), a4 = new Array(4);
  for (let c = 0; c < 40320; c++) { decodePermN(c, 8, a8); check(encodePermN(a8, 8) === c, "perm8 roundtrip " + c); }
  for (let s = 0; s < 24; s++) { decodePermN(s, 4, a4); check(encodePermN(a4, 4) === s, "perm4 roundtrip " + s); }
  // cubie -> facelet-perm -> cubie round-trip, and conjugation legality:
  // conjugation fixes the solved cube, preserves the parity/orientation
  // laws, and is inverted by the inverse symmetry.
  const statesEqual = (x, y) => JSON.stringify([x.cp, x.co, x.ep, x.eo]) === JSON.stringify([y.cp, y.co, y.ep, y.eo]);
  const moveObj = (m) => ({ cp: Array.from(MCP.slice(m * 8, m * 8 + 8)), co: Array.from(MCO.slice(m * 8, m * 8 + 8)), ep: Array.from(MEP.slice(m * 12, m * 12 + 12)), eo: Array.from(MEO.slice(m * 12, m * 12 + 12)) });
  const parityOf = (a) => { let inv = 0; for (let i = 0; i < a.length; i++) for (let j = i + 1; j < a.length; j++) if (a[j] < a[i]) inv++; return inv % 2; };
  const isLegal = (c) => c.co.reduce((a, b) => a + b, 0) % 3 === 0 && c.eo.reduce((a, b) => a + b, 0) % 2 === 0 && parityOf(c.cp) === parityOf(c.ep);
  check(statesEqual(conjugateCubie(solvedCubie(), 1), solvedCubie()), "conjugation fixes solved (axis 1)");
  check(statesEqual(conjugateCubie(solvedCubie(), 2), solvedCubie()), "conjugation fixes solved (axis 2)");
  for (let trial = 0; trial < 200; trial++) {
    let s = solvedCubie();
    for (let k = 0; k < 15; k++) s = applyCubieMove(s, BASE_MOVES[FACES[(rnd() * 6) | 0]]);
    check(isLegal(s), "random state legal " + trial);
    for (let sym = 0; sym < 3; sym++) {
      const t = conjugateCubie(s, sym);
      check(isLegal(t), "conjugated state legal sym=" + sym + " trial=" + trial);
      const back = conjugateCubieByPerm(t, SYM_PERM_INV[sym], SYM_PERM[sym]);
      check(statesEqual(back, s), "conjugation roundtrip sym=" + sym + " trial=" + trial);
    }
  }
  // symmetry equivariance: conjugate(move(s)) == mappedMove(conjugate(s))
  for (let sym = 0; sym < 3; sym++) {
    for (let trial = 0; trial < 100; trial++) {
      let s = solvedCubie();
      for (let k = 0; k < 10; k++) s = applyCubieMove(s, BASE_MOVES[FACES[(rnd() * 6) | 0]]);
      const m = (rnd() * 18) | 0;
      const lhs = conjugateCubie(applyCubieMove(s, moveObj(m)), sym);
      const pm = SYM_FACE[sym][FACE_OF[m]] * 3 + (m % 3);
      const rhs = applyCubieMove(conjugateCubie(s, sym), moveObj(pm));
      check(statesEqual(lhs, rhs), "symmetry equivariance sym=" + sym + " trial=" + trial);
    }
  }
  // move tables vs cubie application on a deterministic pseudo-random state set
  for (let trial = 0; trial < 200; trial++) {
    let s = solvedCubie();
    for (let k = 0; k < 15; k++) s = applyCubieMove(s, BASE_MOVES[FACES[(rnd() * 6) | 0]]);
    const m = (rnd() * 18) | 0;
    const s2 = applyCubieMove(s, { cp: Array.from(MCP.slice(m * 8, m * 8 + 8)), co: Array.from(MCO.slice(m * 8, m * 8 + 8)), ep: Array.from(MEP.slice(m * 12, m * 12 + 12)), eo: Array.from(MEO.slice(m * 12, m * 12 + 12)) });
    check(encodeTwist(s2.co) === twistMove[encodeTwist(s.co) * 18 + m], "twistMove trial " + trial);
    check(encodeFlip(s2.eo) === flipMove[encodeFlip(s.eo) * 18 + m], "flipMove trial " + trial);
    check(encodeSlice(s2.ep) === sliceMove[encodeSlice(s.ep) * 18 + m], "sliceMove trial " + trial);
  }
  // multi-step coordinate tracking vs cubie application (the DFS relies on this)
  for (let trial = 0; trial < 200; trial++) {
    let s = solvedCubie();
    let fl = 0, tw = 0, sl = encodeSlice(s.ep);
    for (let k = 0; k < 15; k++) {
      const m = (rnd() * 18) | 0;
      s = applyCubieMove(s, { cp: Array.from(MCP.slice(m * 8, m * 8 + 8)), co: Array.from(MCO.slice(m * 8, m * 8 + 8)), ep: Array.from(MEP.slice(m * 12, m * 12 + 12)), eo: Array.from(MEO.slice(m * 12, m * 12 + 12)) });
      fl = flipMove[fl * 18 + m];
      tw = twistMove[tw * 18 + m];
      sl = sliceMove[sl * 18 + m];
    }
    check(fl === encodeFlip(s.eo), "multi-step flip trial " + trial + " got " + fl + " want " + encodeFlip(s.eo));
    check(tw === encodeTwist(s.co), "multi-step twist trial " + trial);
    check(sl === encodeSlice(s.ep), "multi-step slice trial " + trial + " got " + sl + " want " + encodeSlice(s.ep));
  }
  // pruning tables: every entry reachable (no -1)
  for (const [name, t] of [["flipSlice", pFlipSlice], ["twistSlice", pTwistSlice], ["cornerSlice", pCornerSlice], ["edgeSlice", pEdgeSlice], ["twistFlip", pTwistFlip]]) {
    let neg = 0, mx = 0;
    for (let i = 0; i < t.length; i++) { if (t[i] < 0) neg++; if (t[i] > mx) mx = t[i]; }
    console.log(`prune ${name}: size=${t.length} unfilled=${neg} maxDepth=${mx}`);
    check(neg === 0, name + " has unfilled entries: " + neg);
  }
  // solve a fixed scramble and verify
  let scr = solvedCubie();
  const seq = [0, 4, 8, 12, 2, 16, 5, 10, 1, 15, 7, 3, 13, 17, 6, 11];
  for (const m of seq) scr = applyCubieMove(scr, { cp: Array.from(MCP.slice(m * 8, m * 8 + 8)), co: Array.from(MCO.slice(m * 8, m * 8 + 8)), ep: Array.from(MEP.slice(m * 12, m * 12 + 12)), eo: Array.from(MEO.slice(m * 12, m * 12 + 12)) });
  const sol = solveAll([scr])[0];
  check(!!sol, "fixed scramble unsolved");
  if (sol) {
    let v = scr;
    for (const name of sol) {
      const mi = MOVE_NAMES.indexOf(name);
      v = applyCubieMove(v, { cp: Array.from(MCP.slice(mi * 8, mi * 8 + 8)), co: Array.from(MCO.slice(mi * 8, mi * 8 + 8)), ep: Array.from(MEP.slice(mi * 12, mi * 12 + 12)), eo: Array.from(MEO.slice(mi * 12, mi * 12 + 12)) });
    }
    check(isSolved(v), "fixed scramble solution does not solve");
    console.log("fixed scramble solution:", sol.length, "moves:", sol.join(" "));
    console.log("final state after solution: flip=", encodeFlip(v.eo), "twist=", encodeTwist(v.co), "slice=", encodeSlice(v.ep), "cp=", encodeCP(v.cp), "ep8=", encodeEP8(v.ep), "sp=", encodeSP(v.ep));
    console.log("scramble coords: flip=", encodeFlip(scr.eo), "twist=", encodeTwist(scr.co), "slice=", encodeSlice(scr.ep), "cp=", encodeCP(scr.cp), "ep8=", encodeEP8(scr.ep), "sp=", encodeSP(scr.ep));
  }
  console.log(fails === 0 ? "SELFTEST OK" : "SELFTEST FAILED: " + fails);
  process.exit(fails === 0 ? 0 : 1);
}

// ---------------------------------------------------------------------------
function main() {
  const stats = process.argv[2] === "--stats";
  // The harness tells the program where the set lives: MAKEFUN_INPUT_DIR /
  // MAKEFUN_OUTPUT_DIR (process driver), falling back to the container paths
  // /input and /output (docker driver). These locate files only; they never
  // change what is computed, so two runs on the same set stay byte-identical.
  const inputDir = stats ? process.argv[3] : process.env.MAKEFUN_INPUT_DIR || process.argv[2] || "/input";
  const outputDir = stats ? process.argv[4] : process.env.MAKEFUN_OUTPUT_DIR || process.argv[3] || "/output";
  buildMoveTables();
  buildPruningTables();
  const ids = ["i001", "i002", "i003", "i004", "i005", "i006", "i007", "i008", "i009", "i010"];
  const cubies = [];
  for (const id of ids) {
    const text = fs.readFileSync(path.join(inputDir, id, "cube.txt"), "utf8").trim();
    const facelets = [...text].map((ch) => FACES.indexOf(ch));
    if (facelets.length !== 54 || facelets.some((v) => v < 0)) throw new Error("bad cube.txt for " + id);
    cubies.push(faceletsToCubie(facelets));
  }
  const sols = solveAll(cubies);
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const sol = sols[i];
    if (!sol) throw new Error("no solution found for " + id);
    const dir = path.join(outputDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "solution.txt"), sol.join(" ") + "\n", "utf8");
    console.log(id, sol.length, sol.join(" "));
  }
  if (stats) console.error(statsLog.join("\n"));
}

if (process.argv[2] === "--selftest") {
  buildMoveTables();
  buildPruningTables();
  selfTest();
} else {
  main();
}
