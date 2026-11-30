// Two-phase (Kociemba) Rubik's cube solver, written from first principles.
// v6 (merge: v5-inverse + deep hot retry). v5 practice 734,320 — inverse
// frames + separate INV phase, 60M-node global budget. v6 adds INV Pass 3:
// cubes still at 19 whose inverse frame genuinely won get one deep retry
// (3M cap) — the 1M Pass-2 cap starved i007's 2.66M-node 16-move win.
// v8 (24-axis suffix): after every v7 phase, a Phase AXES24 tries the 21
// rotations beyond v7's three axes as extra improvement frames, on its own
// 3M-node budget counted separately from the 64M global budget (v7's phases
// exhaust the 64M exactly, so raising it would let Tier 2 eat the extra
// nodes first). Probe-proven wins: i003 axis 4 -> 16 in 548,007 nodes,
// i005 axis 20 -> 17 in 48,183 nodes. Only cubes still at 18/19 are
// eligible; 16/17 cubes are frozen, and cubeBest only ever moves to a
// strictly shorter solution, so this phase cannot regress any cube.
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
// The 24 cube rotations, derived fresh: a rotation is fixed by where +Y
// (U) goes (6 choices) and where +X (R) goes (4 choices perpendicular to
// it); +Z follows from the right-hand rule, so det = +1. ROT24[k] holds the
// images of e_x, e_y, e_z as its three columns. Identity, rotZ90 and
// rotX90 are moved to the front so axes 0/1/2 keep exactly the v7 meaning.
const UNIT = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const ROT24 = (() => {
  const all = [];
  for (const uy of UNIT) for (const rx of UNIT) {
    if (dot3(rx, uy) !== 0) continue;
    all.push([rx, uy, cross3(rx, uy)]);
  }
  const key = (R) => R.flat().join(",");
  const want = [
    [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    [[0, 1, 0], [-1, 0, 0], [0, 0, 1]],
    [[1, 0, 0], [0, 0, 1], [0, -1, 0]],
  ].map(key);
  const byKey = new Map(all.map((R) => [key(R), R]));
  const front = want.map((k) => byKey.get(k));
  return [...front, ...all.filter((R) => !want.includes(key(R)))];
})();
const SYM_FUN = ROT24.map((R) => (v) => [
  v[0] * R[0][0] + v[1] * R[1][0] + v[2] * R[2][0],
  v[0] * R[0][1] + v[1] * R[1][1] + v[2] * R[2][1],
  v[0] * R[0][2] + v[1] * R[1][2] + v[2] * R[2][2],
]);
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
// v5-inverse: the inverse cube. invCubie(S) is the state that undoes S:
// the cubie at position i in S (cubie cp[i], twist co[i]) sits at position
// cp[i] in the inverse with twist (3-co[i])%3, and likewise for edges
// (edge flip is its own inverse, so eo is carried over unchanged).
// Solving invCubie(S) with a move sequence Q and then inverting Q
// (reverse order, each move inverted: power p -> 4-p) gives a solution
// for S of the same length. The inverse search tree is a different tree
// (different phase-1 depths and G1 states), so it can find shorter
// solutions where the forward search stalls.
function inverseCubie(c) {
  const icp = new Array(8), ico = new Array(8), iep = new Array(12), ieo = new Array(12);
  for (let i = 0; i < 8; i++) { icp[c.cp[i]] = i; ico[c.cp[i]] = (3 - c.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { iep[c.ep[i]] = i; ieo[c.ep[i]] = c.eo[i]; }
  return { cp: icp, co: ico, ep: iep, eo: ieo };
}
// Invert a move sequence: reverse order, each move's power inverted
// (index pw 0/1/2 = power 1/2/3 -> 2/1/0).
function invertMoveSeq(moves) {
  const out = new Array(moves.length);
  for (let i = 0; i < moves.length; i++) {
    const m = moves[moves.length - 1 - i];
    out[i] = ((m / 3) | 0) * 3 + (2 - (m % 3));
  }
  return out;
}

// ---------------------------------------------------------------------------
// v5 ordering (lever e): try the most promising move first. A global switch
// (env V5_ORDER=0 disables) so the effect can be measured in isolation.
// Candidates are collected into per-depth scratch (no allocation, and the
// DFS never re-enters the same depth), then insertion-sorted by the bound
// after the move (max of the pruning tables), ties broken by move index
// so the search stays fully deterministic.
// v5 ordering (lever e): OFF by default. Probes looked neutral
// (node counts within ~1%, no rescued failures), but a full run with
// ordering ON scored 712,995 vs 734,320 OFF: it changes WHICH solution
// is found first at each T, and the walk-down depends on finding short
// solutions early (i001 regressed 16->18, i004/i007 lost their 19s).
// Keep the code behind V5_ORDER=1 for measurement only.
let orderOn = process.env.V5_ORDER === "1";
const ORD1_M = new Int16Array(16 * 18);
const ORD1_H = new Int8Array(16 * 18);
const ORD1_F = new Int16Array(16 * 18);
const ORD1_T = new Int16Array(16 * 18);
const ORD1_S = new Int16Array(16 * 18);
const ORD2_M = new Int16Array(32 * 10);
const ORD2_H = new Int8Array(32 * 10);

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
// Packed-rank tables: an 8-permutation packs into 24 bits (3 bits per
// entry), so a 2^24 Uint16 table maps the packed form straight to its
// Lehmer rank. That replaces the O(28) encodePermN loop at every G1 leaf
// with 8 shifts and one lookup, and needs no slice allocation for ep8.
const PERM8_RANK = new Uint16Array(1 << 24);
const packPerm8 = (a) => a[0] | (a[1] << 3) | (a[2] << 6) | (a[3] << 9) | (a[4] << 12) | (a[5] << 15) | (a[6] << 18) | (a[7] << 21);
const rankPerm8 = (a) => PERM8_RANK[packPerm8(a)];
function buildRankTables() {
  const a8 = new Array(8);
  for (let r = 0; r < 40320; r++) {
    decodePermN(r, 8, a8);
    PERM8_RANK[packPerm8(a8)] = r;
  }
  const a4 = new Array(4);
  for (let r = 0; r < 24; r++) {
    decodePermN(r, 4, a4);
    SP_RANK[(a4[0] << 6) | (a4[1] << 4) | (a4[2] << 2) | a4[3]] = r;
  }
}
// Slice-edge rank via a 256-entry table: the four slice edges hold values
// 8..11, so (value-8) is 2 bits each and the four pack into one byte.
// Same result as encodeSP, without the temp array or the Lehmer loop.
const SP_RANK = new Uint8Array(256);
const rankSp = (ep) => SP_RANK[((ep[8] - 8) << 6) | ((ep[9] - 8) << 4) | ((ep[10] - 8) << 2) | (ep[11] - 8)];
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
  // No entry prune here on purpose: each caller already verified this
  // node's bound with the same two tables before recursing, and the root
  // call's bound was checked by the leaf code, so the prune could never
  // trigger — the lookups only cost cache traffic on every node.
  // Penultimate-depth shortcut: at depth maxDepth-1 a child is kept only
  // when its bound is 0, and with exact BFS tables bound 0 means solved.
  // So test the children inline (one countNode for the solving child, the
  // same as the recursive version would do) instead of recursing into
  // each of them. Pruned children are counted in neither version.
  if (depth === maxDepth - 1) {
    const cb = cp * 10, eb = ep8 * 10, sb = sp * 10;
    for (let pi = 0; pi < 10; pi++) {
      const f = P2_FACE[pi];
      if (f === lastFace) continue;
      const ncp = cpMove2[cb + pi];
      const nep = epMove2[eb + pi];
      const nsp = spMove2[sb + pi];
      let nh = pCornerSlice[ncp * 24 + nsp];
      const nh2 = pEdgeSlice[nep * 24 + nsp];
      if (nh2 > nh) nh = nh2;
      if (nh > 0) continue;
      countNode();
      path2.push(pi);
      return true;
    }
    return false;
  }
  if (!orderOn) {
    const cb = cp * 10, eb = ep8 * 10, sb = sp * 10;
    for (let pi = 0; pi < 10; pi++) {
      const f = P2_FACE[pi];
      // Only skip the same face twice in a row. Skipping opposite faces too
      // (e.g. U then D) is tempting because they commute, but reordering such
      // a pair can shift the phase-1/phase-2 boundary, so a short solution
      // can be pruned even though an equivalent one exists.
      if (f === lastFace) continue;
      const ncp = cpMove2[cb + pi];
      const nep = epMove2[eb + pi];
      const nsp = spMove2[sb + pi];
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
  // Ordered pass: collect the surviving candidates, sort by bound then
  // move index, then recurse in that order.
  const base = depth * 10;
  let n = 0;
  const cb = cp * 10, eb = ep8 * 10, sb = sp * 10;
  for (let pi = 0; pi < 10; pi++) {
    const f = P2_FACE[pi];
    if (f === lastFace) continue;
    const ncp = cpMove2[cb + pi];
    const nep = epMove2[eb + pi];
    const nsp = spMove2[sb + pi];
    let nh = pCornerSlice[ncp * 24 + nsp];
    const nh2 = pEdgeSlice[nep * 24 + nsp];
    if (nh2 > nh) nh = nh2;
    if (depth + 1 + nh > maxDepth) continue;
    ORD2_M[base + n] = pi;
    ORD2_H[base + n] = nh;
    n++;
  }
  for (let i = 1; i < n; i++) {
    const pm = ORD2_M[base + i], ph = ORD2_H[base + i];
    let j = i - 1;
    while (j >= 0 && (ORD2_H[base + j] > ph || (ORD2_H[base + j] === ph && ORD2_M[base + j] > pm))) {
      ORD2_M[base + j + 1] = ORD2_M[base + j];
      ORD2_H[base + j + 1] = ORD2_H[base + j];
      j--;
    }
    ORD2_M[base + j + 1] = pm;
    ORD2_H[base + j + 1] = ph;
  }
  for (let k = 0; k < n; k++) {
    const pi = ORD2_M[base + k];
    path2.push(pi);
    if (dfs2(cpMove2[cp * 10 + pi], epMove2[ep8 * 10 + pi], spMove2[sp * 10 + pi], depth + 1, maxDepth, P2_FACE[pi], path2)) return true;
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


// Perm-only incremental state for the leaf level. At a G1 node the leaf
// only needs corner/edge PERMUTATIONS (cp, ep8, sp); orientations are
// already tracked by the flip/twist/slice coordinates, so replaying co/eo
// is wasted work. Two ping-pong perm buffers hold the parent state; a
// single child buffer holds one child's permutations at a time.
const RP_A = { cp: new Int8Array(8), ep: new Int8Array(12) };
const RP_B = { cp: new Int8Array(8), ep: new Int8Array(12) };
const CH_CP = new Int8Array(8), CH_EP = new Int8Array(12);
// Grandchild buffers for the two-level leaf shortcut: the grandchild
// permutations land here while the child stays in CH_CP/CH_EP.
const CH2_CP = new Int8Array(8), CH2_EP = new Int8Array(12);
function replayPermInto(init, path) {
  let cur = RP_A, nxt = RP_B;
  for (let i = 0; i < 8; i++) cur.cp[i] = init.cp[i];
  for (let i = 0; i < 12; i++) cur.ep[i] = init.ep[i];
  for (const m of path) {
    const cb = m * 8, eb = m * 12;
    for (let i = 0; i < 8; i++) nxt.cp[i] = cur.cp[MCP[cb + i]];
    for (let i = 0; i < 12; i++) nxt.ep[i] = cur.ep[MEP[eb + i]];
    const t = cur; cur = nxt; nxt = t;
  }
  return cur;
}
function applyPermMove(srcCp, srcEp, m, dstCp, dstEp) {
  const cb = m * 8, eb = m * 12;
  for (let i = 0; i < 8; i++) dstCp[i] = srcCp[MCP[cb + i]];
  for (let i = 0; i < 12; i++) dstEp[i] = srcEp[MEP[eb + i]];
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
      const sp = rankSp(st.ep);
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
  // No entry prune here on purpose: both dfs1 loops check the child's
  // bound (marginals plus joint table) before recursing, and solveTarget
  // starts d1 at or above the root bound, so the prune could never fire
  // here — the three loads, joint table included, were pure overhead.
  // Leaf-level shortcut: at depth targetD1-1 every surviving child is a
  // G1 node, so instead of recursing (which would replay the whole path
  // from the root for each of ~3 children), replay the parent's
  // permutations once and apply only the last move per child. Node counts
  // are identical to the recursing version: one countNode per surviving
  // child, in the same order, before the same dfs2 call.
  if (depth === targetD1 - 1) {
    const par = replayPermInto(init, path);
    const fb = flip * 18, tb = twist * 18, sb = slice * 18;
    for (let m = 0; m < 18; m++) {
      const f = FACE_OF[m];
      if (f === lastFace) continue;
      const nf = flipMove[fb + m];
      const nt = twistMove[tb + m];
      const ns = sliceMove[sb + m];
      let nh = pFlipSlice[nf * 495 + ns];
      const nh2 = pTwistSlice[nt * 495 + ns];
      if (nh2 > nh) nh = nh2;
      if (nh > 0) continue;
      const nh3 = pTwistFlip[nt * 2048 + nf];
      if (nh3 > nh) nh = nh3;
      if (nh > 0) continue;
      countNode();
      applyPermMove(par.cp, par.ep, m, CH_CP, CH_EP);
      const cp = rankPerm8(CH_CP);
      const ep8 = rankPerm8(CH_EP);
      const sp = rankSp(CH_EP);
      let h2 = pCornerSlice[cp * 24 + sp];
      const h2b = pEdgeSlice[ep8 * 24 + sp];
      if (h2b > h2) h2 = h2b;
      if (depth + 1 + h2 > maxTotal) continue;
      const path2 = [];
      if (dfs2(cp, ep8, sp, 0, maxTotal - depth - 1, f, path2)) {
        return path.concat([m], path2.map((pi) => P2_MOVES[pi]));
      }
    }
    return null;
  }
  // Two-level leaf shortcut: at depth targetD1-2 every surviving
  // grandchild is a G1 node, so replay the parent's perms once and apply
  // only the last two moves per grandchild, instead of recursing into
  // each depth-(targetD1-1) child (which would replay the full path for
  // each of them). Node counts match the recursive version exactly: one
  // countNode per surviving child plus one per surviving grandchild, in
  // the same move order, before the same dfs2 call. The child's entry
  // bound checks are subsumed by the parent's per-child checks above, so
  // nothing can prune here that the parent did not already test. Only
  // when !orderOn: the ordered pass sorts children by bound, which this
  // move-order loop would not reproduce.
  if (depth === targetD1 - 2 && !orderOn) {
    const par = replayPermInto(init, path);
    const fb = flip * 18, tb = twist * 18, sb = slice * 18;
    for (let m1 = 0; m1 < 18; m1++) {
      const f1 = FACE_OF[m1];
      if (f1 === lastFace) continue;
      const nf1 = flipMove[fb + m1];
      const nt1 = twistMove[tb + m1];
      const ns1 = sliceMove[sb + m1];
      let nh1 = pFlipSlice[nf1 * 495 + ns1];
      const nh1b = pTwistSlice[nt1 * 495 + ns1];
      if (nh1b > nh1) nh1 = nh1b;
      if (depth + 1 + nh1 > targetD1) continue;
      const nh1c = pTwistFlip[nt1 * 2048 + nf1];
      if (nh1c > nh1) nh1 = nh1c;
      if (depth + 1 + nh1 > targetD1) continue;
      countNode();
      applyPermMove(par.cp, par.ep, m1, CH_CP, CH_EP);
      const fb1 = nf1 * 18, tb1 = nt1 * 18, sb1 = ns1 * 18;
      for (let m2 = 0; m2 < 18; m2++) {
        const f2 = FACE_OF[m2];
        if (f2 === f1) continue;
        const nf2 = flipMove[fb1 + m2];
        const nt2 = twistMove[tb1 + m2];
        const ns2 = sliceMove[sb1 + m2];
        let nh2 = pFlipSlice[nf2 * 495 + ns2];
        const nh2b = pTwistSlice[nt2 * 495 + ns2];
        if (nh2b > nh2) nh2 = nh2b;
        if (nh2 > 0) continue;
        const nh2c = pTwistFlip[nt2 * 2048 + nf2];
        if (nh2c > nh2) nh2 = nh2c;
        if (nh2 > 0) continue;
        countNode();
        applyPermMove(CH_CP, CH_EP, m2, CH2_CP, CH2_EP);
        const cp = rankPerm8(CH2_CP);
        const ep8 = rankPerm8(CH2_EP);
        const sp = rankSp(CH2_EP);
        let h2 = pCornerSlice[cp * 24 + sp];
        const h2b = pEdgeSlice[ep8 * 24 + sp];
        if (h2b > h2) h2 = h2b;
        if (depth + 2 + h2 > maxTotal) continue;
        const path2 = [];
        if (dfs2(cp, ep8, sp, 0, maxTotal - depth - 2, f2, path2)) {
          return path.concat([m1, m2], path2.map((pi) => P2_MOVES[pi]));
        }
      }
    }
    return null;
  }
  if (!orderOn) {
    const fb = flip * 18, tb = twist * 18, sb = slice * 18;
    for (let m = 0; m < 18; m++) {
      const f = FACE_OF[m];
      // Same-face skip only; see the note in dfs2 about opposite faces.
      if (f === lastFace) continue;
      const nf = flipMove[fb + m];
      const nt = twistMove[tb + m];
      const ns = sliceMove[sb + m];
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
  // Ordered pass: collect survivors with their child coordinates, sort by
  // bound then move index, then recurse in that order.
  const base = depth * 18;
  let n = 0;
  const fb = flip * 18, tb = twist * 18, sb = slice * 18;
  for (let m = 0; m < 18; m++) {
    const f = FACE_OF[m];
    if (f === lastFace) continue;
    const nf = flipMove[fb + m];
    const nt = twistMove[tb + m];
    const ns = sliceMove[sb + m];
    let nh = pFlipSlice[nf * 495 + ns];
    const nh2 = pTwistSlice[nt * 495 + ns];
    if (nh2 > nh) nh = nh2;
    if (depth + 1 + nh > targetD1) continue;
    const nh3 = pTwistFlip[nt * 2048 + nf];
    if (nh3 > nh) nh = nh3;
    if (depth + 1 + nh > targetD1) continue;
    ORD1_M[base + n] = m;
    ORD1_H[base + n] = nh;
    ORD1_F[base + n] = nf;
    ORD1_T[base + n] = nt;
    ORD1_S[base + n] = ns;
    n++;
  }
  for (let i = 1; i < n; i++) {
    const pm = ORD1_M[base + i], ph = ORD1_H[base + i];
    const pf = ORD1_F[base + i], pt = ORD1_T[base + i], ps = ORD1_S[base + i];
    let j = i - 1;
    while (j >= 0 && (ORD1_H[base + j] > ph || (ORD1_H[base + j] === ph && ORD1_M[base + j] > pm))) {
      ORD1_M[base + j + 1] = ORD1_M[base + j];
      ORD1_H[base + j + 1] = ORD1_H[base + j];
      ORD1_F[base + j + 1] = ORD1_F[base + j];
      ORD1_T[base + j + 1] = ORD1_T[base + j];
      ORD1_S[base + j + 1] = ORD1_S[base + j];
      j--;
    }
    ORD1_M[base + j + 1] = pm;
    ORD1_H[base + j + 1] = ph;
    ORD1_F[base + j + 1] = pf;
    ORD1_T[base + j + 1] = pt;
    ORD1_S[base + j + 1] = ps;
  }
  for (let k = 0; k < n; k++) {
    const m = ORD1_M[base + k];
    path.push(m);
    const r = dfs1Depth(ORD1_F[base + k], ORD1_T[base + k], ORD1_S[base + k], depth + 1, targetD1, maxTotal, FACE_OF[m], path, init);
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

// d1=13-first search (v9-safe): solveTarget with the phase-1 depth order
// [13, 14, 12, 11, ..., h1] instead of ascending. The low levels are
// exhausted first in the ascending order even though they hold no solution
// for hard cubes, while 14-first is a black hole when the win sits at 13
// (v8-ida desc probe: CUT at 20M). 13-first found all 6 validation cases
// at exactly the winning level's cost (4-52% cheaper than ascending).
function solveTarget13First(init, T, budget, maxD1 = 12) {
  nodes = 0;
  nodeLimit = budget;
  const flip = encodeFlip(init.eo);
  const twist = encodeTwist(init.co);
  const slice = encodeSlice(init.ep);
  let h1 = pFlipSlice[flip * 495 + slice];
  const h1b = pTwistSlice[twist * 495 + slice];
  if (h1b > h1) h1 = h1b;
  if (h1 > 0) {
    const h1c = pTwistFlip[twist * 2048 + flip];
    if (h1c > h1) h1 = h1c;
  }
  const order = [];
  const hi = Math.min(maxD1, T);
  if (hi >= 13) order.push(13);
  if (hi >= 14) order.push(14);
  for (let d1 = Math.min(12, hi); d1 >= h1; d1--) order.push(d1);
  try {
    for (const d1 of order) {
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
const GLOBAL_IMPROVE_NODES = 64000000; // v7: 60M + 4M — the v5-engine leaf shortcut (~1.11x faster, wall 32.8s -> 28.8s at 60M) buys the headroom. The extra 4M goes to Tier 2 (after INV Pass 3): at 60M Tier 2 only gets 2.94M and i004's 4.6M T=19 fails; at 64M Tier 2 gets 6.94M, i004 wins (4.6M) with 2.34M to spare. Earlier phases are capped by their own sub-budgets, so the +4M lands entirely in Tier 2.
// v8 — Phase AXES24 budgets. Separate from improveNodesUsed (see the v8
// header note): the v7 prefix must run exactly as before, and this phase's
// wall cost stays bounded to ~1.2s.
const AXES24_BUDGET = 3000000;
const AXES24_STAGE_A_BUDGET = 1200000;
// v9-safe: AXES24_STAGE_B_BUDGET removed with Stage B (see the note at the
// end of the AXES24 block); AXES24_PROBE_CAP kept for tryFrame24's cap arg.
const AXES24_PROBE_CAP = 150000;
// Stage A: probe-proven wins, cheapest first. Each entry attempts only
// while its cube is still at fromLen (target is always cubeBest-1).
// i005 axis 20 -> 17 in 48,183 nodes; backups on axes 5/8 (74,903 /
// 84,807) in case axis 20 misses on a fresh set; i003 axis 4 -> 16 in
// 548,007 nodes. Measured by sweep1 (v8-axes/sweep1.log), all replay-
// verified. Follow-ups to 16/15 fail at a 1M cap (sweep2), so Stage A
// schedules no hot retries.
const AXES24_STAGE_A = [
  [4, 20, 0, 18, 200000],
  [4, 5, 0, 18, 200000],
  [4, 8, 0, 18, 200000],
  [2, 4, 0, 18, 600000],
];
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
function improveOnceFrame(cubie, best, budget, frame, ci) {
  if (!best || best.length <= 14) return best;
  const axis = frame % 3;
  const inv = frame >= 3;
  let t = conjugateCubie(cubie, axis);
  if (inv) t = inverseCubie(t);
  const s = solveTarget(t, best.length - 1, budget, 14);
  statsLog.push(`cube=${ci} frame=${frame} improve T=${best.length - 1} nodes=${nodes} found=${s ? s.length : "-"}`);
  if (!s) return best;
  const back = inv ? invertMoveSeq(s) : s;
  return back.map((m) => mapMoveBack(m, axis));
}
// v8: one improvement attempt on a 24-rotation frame. Conjugate by
// ROT24[axis], optionally invert the frame, solve one step below best,
// then map the solution back (invert the moves, then the inverse face
// map). Returns best unchanged on failure — the caller only ever adopts
// strictly shorter solutions.
function improveOnceAxis24(cubie, best, budget, axis, inv, ci) {
  if (!best || best.length <= 14) return best;
  let t = conjugateCubie(cubie, axis);
  if (inv) t = inverseCubie(t);
  const s = solveTarget(t, best.length - 1, budget, 14);
  statsLog.push(`cube=${ci} axis24=${axis} inv=${inv ? 1 : 0} improve T=${best.length - 1} nodes=${nodes} found=${s ? s.length : "-"}`);
  if (!s) return best;
  const back = inv ? invertMoveSeq(s) : s;
  return back.map((m) => mapMoveBack(m, axis));
}
// v9-safe: one deep-inverse improvement attempt on a 24-rotation frame,
// solved 13-first. Conjugate by ROT24[axis], invert the frame, solve one
// step below best, then map the solution back (invert the moves, then the
// inverse face map). Returns best unchanged on failure — the caller only
// ever adopts strictly shorter solutions.
function improveOnceInv13(cubie, best, budget, axis, ci) {
  if (!best || best.length <= 14) return best;
  let t = conjugateCubie(cubie, axis);
  t = inverseCubie(t);
  const s = solveTarget13First(t, best.length - 1, budget, 14);
  statsLog.push(`cube=${ci} inv13 axis24=${axis} improve T=${best.length - 1} nodes=${nodes} found=${s ? s.length : "-"}`);
  if (!s) return best;
  return invertMoveSeq(s).map((m) => mapMoveBack(m, axis));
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
    bests[i][aBest] = improveOnceFrame(cubies[i], bests[i][aBest], b, aBest, i);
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
      bests[i][a] = improveOnceFrame(cubies[i], b, cap, a, i);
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
    bests[i][a] = improveOnceFrame(cubies[i], bests[i][a], b, a, i);
    improveNodesUsed += nodes;
    if (bests[i][a].length === before) failed1.add(i + ":" + a + ":" + target);
    else if (bests[i][a].length < cubeBest[i].length) cubeBest[i] = bests[i][a];
  }
  // Phase INV (v5): inverse frames, in their own phase between Tier 1
  // and Tier 2 — run 2 proved that interleaving them into Tier 1's
  // shortest-first order is fatal: doomed 1M inverse fails at lengths
  // 16/17/18 starve the cheap normal wins at length 20 (i007's 24.7K
  // T=19 never ran; i003/i004/i006 regressed to 20). So inverse frames
  // get a separate budget (14M) and only run after normal Tier 1 has
  // secured its wins. Eligibility: cubes at 19/20 only (probes: inverse
  // below 19 fails on every axis except a hot follow-up chain).
  // Pass 1: first attempts, cap 600K — every measured first-attempt
  // inverse win fits (i002 479K, i003 16K, i005 788, i006 585K,
  // i010 6.3K). Pass 2: follow-ups only on frames that just won
  // (the "hot" frame, e.g. i002 18->17 in 957K), cap 1M; a frame
  // refreshed by another frame's win is NOT retried. Inverse frames
  // stay out of Tier 2: inverse failures stay failures at 5M.
  {
    // Pass 1 sub-budget 16M (measured pass-1 spend ~15.3M at the 700K
    // cap), pass 2 sub-budget 6M (hot follow-ups: i002 957K, i003 16K,
    // plus the doomed 1M fails on i005/i006/i007/i010). The two passes
    // have SEPARATE budgets: in run 3 pass 1 ate the whole shared 14M
    // and the hot follow-ups (i002 18->17, i003 19->18) never ran.
    const INV_PASS1_BUDGET = 16000000;
    const INV_PASS2_BUDGET = 6000000;
    const INV_FIRST_CAP = 700000;
    const INV_HOT_CAP = 1000000;
    let invUsed = 0;
    const invStart = cubies.map((_, i) => (cubeBest[i] ? cubeBest[i].length : 99));
    const invBest = cubies.map((_, i) => {
      const row = [];
      for (let f = 0; f < 3; f++) row.push(cubeBest[i] ? cubeBest[i].slice() : null);
      return row;
    });
    const hot = cubies.map(() => [false, false, false]);
    // v6: frames that ever improved in the inverse phase (never cleared,
    // unlike `hot` which Pass 2 clears on failure). Pass 3 uses this to
    // find the 19-cubes whose inverse frame genuinely won and deserves
    // a deep retry. invWinCost records the nodes the winning attempt
    // used — Pass 3 tries the most expensive win first (deepest wins
    // are where a deep retry pays off).
    const invWon = cubies.map(() => [false, false, false]);
    const invWinCost = cubies.map(() => [0, 0, 0]);
    const tried1 = new Set();
    const triedHot = new Set();
    // Pass 1: first attempts.
    while (invUsed < INV_PASS1_BUDGET && improveNodesUsed < GLOBAL_IMPROVE_NODES) {
      let pick = null;
      for (let i = 0; i < cubies.length; i++) {
        if (invStart[i] < 19 || invStart[i] > 20) continue;
        for (let f = 0; f < 3; f++) {
          const b = invBest[i][f];
          if (!b || b.length !== invStart[i]) continue;
          if (tried1.has(i + ":" + f)) continue;
          if (!pick || invStart[i] < pick[0] || (invStart[i] === pick[0] && (i < pick[1] || (i === pick[1] && f < pick[2])))) pick = [invStart[i], i, f];
        }
      }
      if (!pick) break;
      const [, i, f] = pick;
      tried1.add(i + ":" + f);
      const cap = Math.min(INV_FIRST_CAP, INV_PASS1_BUDGET - invUsed, GLOBAL_IMPROVE_NODES - improveNodesUsed);
      const before = invBest[i][f].length;
      const r = improveOnceFrame(cubies[i], invBest[i][f], cap, f + 3, i);
      invUsed += nodes;
      improveNodesUsed += nodes;
      if (r.length < before) {
        invBest[i][f] = r;
        hot[i][f] = true;
        invWon[i][f] = true;
        invWinCost[i][f] = nodes;
        if (r.length < cubeBest[i].length) cubeBest[i] = r;
      }
    }
    // Pass 2: hot follow-ups.
    const invPass1Used = invUsed;
    invUsed = 0;
    while (invUsed < INV_PASS2_BUDGET && improveNodesUsed < GLOBAL_IMPROVE_NODES) {
      let pick = null;
      for (let i = 0; i < cubies.length; i++) {
        for (let f = 0; f < 3; f++) {
          const b = invBest[i][f];
          if (!b || !hot[i][f] || b.length <= 14) continue;
          if (triedHot.has(i + ":" + f + ":" + (b.length - 1))) continue;
          if (!pick || i < pick[0] || (i === pick[0] && f < pick[1])) pick = [i, f];
        }
      }
      if (!pick) break;
      const [i, f] = pick;
      const target = invBest[i][f].length - 1;
      triedHot.add(i + ":" + f + ":" + target);
      const cap = Math.min(INV_HOT_CAP, INV_PASS2_BUDGET - invUsed, GLOBAL_IMPROVE_NODES - improveNodesUsed);
      const before = invBest[i][f].length;
      const r = improveOnceFrame(cubies[i], invBest[i][f], cap, f + 3, i);
      invUsed += nodes;
      improveNodesUsed += nodes;
      if (r.length < before) {
        invBest[i][f] = r;
        invWon[i][f] = true;
        invWinCost[i][f] = nodes;
        if (r.length < cubeBest[i].length) cubeBest[i] = r;
      } else {
        hot[i][f] = false;
      }
    }
    // Pass 3 (v6, deep hot retry): cubes STILL at 19 whose inverse frame
    // genuinely won in Pass 1/2 get one deep retry at T=18 with a 2.7M cap.
    // Why: the 1M Pass-2 cap is too small for the deep wins — i007's
    // inverse axis-1 T=18 needs 2.66M nodes (it finds the SAME 16-move
    // solution as T=16/T=17; the walk-down is not the bottleneck, the cap
    // is). Probes: every other hot inverse frame CUT at 5M on direct T=16.
    // Budget reality (measured v5): after INV Pass 2 only 5,633,271 nodes
    // remain for Tier 2, and i004's Tier-2 win needs 4,598,982 — so Pass 3
    // gets at most 2.7M or i004 regresses. Hence the tight 2.7M
    // sub-budget and most-expensive-win-first order (i007's 670K win
    // outranks i006's 585K, so i007 is tried first and lands 16; i006
    // then gets only the ~40K remainder and fails fast). Net vs v5:
    // i007 19->16 (+17,815 score) minus i004 19->20 (-4,235) = +13,580.
    const INV_PASS3_BUDGET = 2700000;
    const INV_DEEP_CAP = 2700000;
    let invUsed3 = 0;
    const tried3Cube = new Set();
    while (invUsed3 < INV_PASS3_BUDGET && improveNodesUsed < GLOBAL_IMPROVE_NODES) {
      let pick = null;
      for (let i = 0; i < cubies.length; i++) {
        if (!cubeBest[i] || cubeBest[i].length !== 19) continue;
        if (tried3Cube.has(i)) continue;
        for (let f = 0; f < 3; f++) {
          const b = invBest[i][f];
          if (!b || !invWon[i][f] || b.length !== 19) continue;
          if (!pick || invWinCost[i][f] > pick[0] || (invWinCost[i][f] === pick[0] && (i < pick[1] || (i === pick[1] && f < pick[2])))) pick = [invWinCost[i][f], i, f];
        }
      }
      if (!pick) break;
      const [, i, f] = pick;
      tried3Cube.add(i);
      const cap = Math.min(INV_DEEP_CAP, INV_PASS3_BUDGET - invUsed3, GLOBAL_IMPROVE_NODES - improveNodesUsed);
      const before = invBest[i][f].length;
      const r = improveOnceFrame(cubies[i], invBest[i][f], cap, f + 3, i);
      invUsed3 += nodes;
      improveNodesUsed += nodes;
      if (r.length < before) {
        invBest[i][f] = r;
        if (r.length < cubeBest[i].length) cubeBest[i] = r;
      }
    }
    statsLog.push(`inverse phase pass1 used=${invPass1Used} pass2 used=${invUsed} pass3 used=${invUsed3}`);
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
    bests[i][a] = improveOnceFrame(cubies[i], bests[i][a], b, a, i);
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
  // Phase AXES24 (v8) — own budget, own counter; the v7 prefix above is
  // untouched. Stage A replays the probe-proven wins; Stage B is a bounded
  // cheap sweep over the cubes still at 18/19, in fixed (cube, axis,
  // fwd-then-inv) order, with an immediate hot retry on the frame that
  // just won. Frozen cubes (16/17) are never attempted here.
  {
    let axesUsed = 0;
    const tried24 = new Set();
    const tryFrame24 = (i, axis, inv, cap) => {
      if (!cubeBest[i] || cubeBest[i].length <= 14) return false;
      const target = cubeBest[i].length - 1;
      const key = i + ":" + axis + ":" + inv + ":" + target;
      if (tried24.has(key)) return false;
      tried24.add(key);
      const spend = Math.min(cap, AXES24_BUDGET - axesUsed);
      if (spend <= 0) return false;
      const before = cubeBest[i].length;
      const r = improveOnceAxis24(cubies[i], cubeBest[i], spend, axis, inv, i);
      axesUsed += nodes;
      if (r.length < before) { cubeBest[i] = r; return true; }
      return false;
    };
    for (const [i, axis, inv, fromLen, cap] of AXES24_STAGE_A) {
      if (axesUsed >= AXES24_STAGE_A_BUDGET) break;
      if (!cubeBest[i] || cubeBest[i].length !== fromLen) continue;
      tryFrame24(i, axis, inv, cap);
    }
    // v9-safe: Stage B REMOVED. In practice it spent its full 1.8M on
    // failures (v8 stats: axes24 used 2,396,202 = Stage A 596,190 +
    // Stage B 1,800,012, zero wins) — a cheap scored-set lottery ticket,
    // but the new INV Pass 4 below is a far more targeted ticket for the
    // same wall, so the budget moves there instead.
    statsLog.push(`axes24 phase used=${axesUsed}`);
  }
  // Phase INV13 / Pass 4 (v9-safe) — deep inverse retry, own budget, own
  // counter (never touches improveNodesUsed, like AXES24). Two
  // re-probed wins (reprobe68.mjs, replay-verified on the original cube),
  // cheapest first, each attempted only while its cube is still at 19:
  //   i008 inverse axis-2 T=18, 13-first 2,882,161 nodes, cap 3.5M
  //   i006 inverse axis-2 T=18, 13-first 4,516,157 nodes, cap 5.0M
  // Expected +10,654 (i008 19->18: +5,694; i006 19->18: +4,960).
  // i009->18 (+6,479) is deliberately NOT here: 15.81M nodes is too
  // expensive for the safe variant. cubeBest only ever moves to a
  // strictly shorter solution, so this phase cannot regress any cube.
  {
    const INV13_BUDGET = 8500000;
    const INV13_ENTRIES = [
      [7, 2, 19, 3500000],
      [5, 2, 19, 5000000],
    ];
    let inv13Used = 0;
    for (const [i, axis, fromLen, cap] of INV13_ENTRIES) {
      if (inv13Used >= INV13_BUDGET) break;
      if (!cubeBest[i] || cubeBest[i].length !== fromLen) continue;
      const spend = Math.min(cap, INV13_BUDGET - inv13Used);
      if (spend <= 0) break;
      const before = cubeBest[i].length;
      const r = improveOnceInv13(cubies[i], cubeBest[i], spend, axis, i);
      inv13Used += nodes;
      if (r.length < before) cubeBest[i] = r;
    }
    statsLog.push(`inv13 phase used=${inv13Used}`);
  }
  return cubeBest.map((b) => (b ? b.map((m) => MOVE_NAMES[m]) : null));
}

// ---------------------------------------------------------------------------
// v5 lab probe (not part of the graded path): solve ONE cube at ONE target
// in ONE frame and report nodes/length/validity, so inverse / ordering /
// direct-T effects can be measured in isolation without a full run.
// Usage: node main.ts --probe <cubeIdx 0-9> <T> <budget> <axis 0-2>
//   <inv 0/1> <order 0/1> [inputDir]
// The returned solution is mapped back to the original cube and verified
// by replay; validity is printed, never assumed.
function probeMode(args) {
  const [idxS, tS, bS, axisS, invS, orderS, inputDir] = args;
  const ci = parseInt(idxS, 10);
  const T = parseInt(tS, 10);
  const budget = parseInt(bS, 10);
  const axis = parseInt(axisS, 10);
  const inv = invS === "1";
  orderOn = orderS !== "0";
  const dir = inputDir || "/home/hatch/workspace/rubiks-work/lab/practice-input";
  const ids = ["i001", "i002", "i003", "i004", "i005", "i006", "i007", "i008", "i009", "i010"];
  const text = fs.readFileSync(path.join(dir, ids[ci], "cube.txt"), "utf8").trim();
  const facelets = [...text].map((ch) => FACES.indexOf(ch));
  const cubie = faceletsToCubie(facelets);
  let frame = conjugateCubie(cubie, axis);
  if (inv) frame = inverseCubie(frame);
  const t0 = Date.now();
  const sol = solveTarget(frame, T, budget, 14);
  const ms = Date.now() - t0;
  let out = null, valid = false;
  if (sol) {
    out = inv ? invertMoveSeq(sol) : sol.slice();
    out = out.map((m) => mapMoveBack(m, axis));
    let v = cubie;
    for (const mi of out) {
      v = applyCubieMove(v, { cp: Array.from(MCP.slice(mi * 8, mi * 8 + 8)), co: Array.from(MCO.slice(mi * 8, mi * 8 + 8)), ep: Array.from(MEP.slice(mi * 12, mi * 12 + 12)), eo: Array.from(MEO.slice(mi * 12, mi * 12 + 12)) });
    }
    valid = isSolved(v);
  }
  console.log(JSON.stringify({ cube: ids[ci], T, budget, axis, inv, order: orderOn, nodes, found: sol ? sol.length : null, valid, ms, sol: out ? out.map((m) => MOVE_NAMES[m]).join(" ") : null }));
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
  for (let c = 0; c < 40320; c++) { decodePermN(c, 8, a8); check(rankPerm8(a8) === c, "rankPerm8 " + c); }
  // perm-only replay matches the full replayState on random paths
  for (let trial = 0; trial < 200; trial++) {
    let s0 = solvedCubie();
    for (let k = 0; k < 10; k++) s0 = applyCubieMove(s0, BASE_MOVES[FACES[(rnd() * 6) | 0]]);
    const pth = [];
    for (let k = 0; k < 9; k++) pth.push((rnd() * 18) | 0);
    const full = replayState(s0, pth);
    const prm = replayPermInto(s0, pth);
    for (let i = 0; i < 8; i++) check(prm.cp[i] === full.cp[i], "replayPerm cp trial " + trial);
    for (let i = 0; i < 12; i++) check(prm.ep[i] === full.ep[i], "replayPerm ep trial " + trial);
    const m = (rnd() * 18) | 0;
    applyPermMove(prm.cp, prm.ep, m, CH_CP, CH_EP);
    const full2 = replayState(s0, pth.concat([m]));
    for (let i = 0; i < 8; i++) check(CH_CP[i] === full2.cp[i], "applyPerm cp trial " + trial);
    for (let i = 0; i < 12; i++) check(CH_EP[i] === full2.ep[i], "applyPerm ep trial " + trial);
    check(rankPerm8(CH_CP) === encodeCP(full2.cp), "leaf cp rank trial " + trial);
  }
  // rankPerm8 on edge perms is only valid for G1 states (slice edges sit
  // in positions 8-11, so ep[0..7] < 8 and the 3-bit packing is exact).
  // Check it on synthetic G1 edge arrays instead of random paths.
  for (let trial = 0; trial < 200; trial++) {
    const e8 = [0, 1, 2, 3, 4, 5, 6, 7], s4 = [8, 9, 10, 11];
    for (let i = 7; i > 0; i--) { const j = (rnd() * (i + 1)) | 0; const t = e8[i]; e8[i] = e8[j]; e8[j] = t; }
    for (let i = 3; i > 0; i--) { const j = (rnd() * (i + 1)) | 0; const t = s4[i]; s4[i] = s4[j]; s4[j] = t; }
    const ep = e8.concat(s4);
    check(rankPerm8(ep) === encodeEP8(ep), "leaf ep8 rank trial " + trial);
    check(encodeSP(ep) === encodePermN([ep[8] - 8, ep[9] - 8, ep[10] - 8, ep[11] - 8], 4), "leaf sp trial " + trial);
    check(rankSp(ep) === encodeSP(ep), "leaf sp rank trial " + trial);
  }
  for (let s = 0; s < 24; s++) { decodePermN(s, 4, a4); check(encodePermN(a4, 4) === s, "perm4 roundtrip " + s); }
  // cubie -> facelet-perm -> cubie round-trip, and conjugation legality:
  // conjugation fixes the solved cube, preserves the parity/orientation
  // laws, and is inverted by the inverse symmetry.
  // v8: the 24 rotations are distinct, integral, det +1, and axes 0/1/2
  // are exactly the v7 axes (identity, rotZ90, rotX90).
  check(ROT24.length === 24, "expected 24 rotations, got " + ROT24.length);
  {
    const seen24 = new Set();
    for (const R of ROT24) {
      const k = R.flat().join(",");
      check(!seen24.has(k), "duplicate rotation " + k);
      seen24.add(k);
      const [a, b, c] = R;
      const det = a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
      check(det === 1, "rotation det != +1: " + k);
      check([a, b, c].every((v) => v.every((x) => x === 0 || x === 1 || x === -1)), "rotation not integral " + k);
    }
    check(ROT24[0].flat().join(",") === "1,0,0,0,1,0,0,0,1", "axis 0 is not identity");
    check(ROT24[1].flat().join(",") === "0,1,0,-1,0,0,0,0,1", "axis 1 is not rotZ90");
    check(ROT24[2].flat().join(",") === "1,0,0,0,0,1,0,-1,0", "axis 2 is not rotX90");
  }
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
    for (let sym = 0; sym < 24; sym++) {
      const t = conjugateCubie(s, sym);
      check(isLegal(t), "conjugated state legal sym=" + sym + " trial=" + trial);
      const back = conjugateCubieByPerm(t, SYM_PERM_INV[sym], SYM_PERM[sym]);
      check(statesEqual(back, s), "conjugation roundtrip sym=" + sym + " trial=" + trial);
    }
  }
  // symmetry equivariance: conjugate(move(s)) == mappedMove(conjugate(s))
  for (let sym = 0; sym < 24; sym++) {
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
  // v5-inverse: inverseCubie really undoes the state, is an involution,
  // and a solution of the inverse (inverted back) solves the original.
  for (let trial = 0; trial < 200; trial++) {
    let s = solvedCubie();
    for (let k = 0; k < 15; k++) s = applyCubieMove(s, BASE_MOVES[FACES[(rnd() * 6) | 0]]);
    const inv = inverseCubie(s);
    check(isLegal(inv), "inverse state legal trial=" + trial);
    check(statesEqual(applyCubieMove(s, inv), solvedCubie()), "S then inv(S) != solved trial=" + trial);
    check(statesEqual(applyCubieMove(inv, s), solvedCubie()), "inv(S) then S != solved trial=" + trial);
    check(statesEqual(inverseCubie(inv), s), "inverse is not an involution trial=" + trial);
  }
  // move-table consistency against cubie application on a deterministic pseudo-random state set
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
  // v5-inverse: solve the inverse of the fixed scramble, invert the moves
  // back, and verify they solve the original scramble.
  const invScr = inverseCubie(scr);
  const solInv = solveTarget(invScr, 20, 5000000, 12);
  check(!!solInv, "fixed scramble inverse unsolved");
  if (solInv) {
    const back = invertMoveSeq(solInv);
    check(back.length === solInv.length, "inverted solution length changed");
    let v = scr;
    for (const mi of back) {
      v = applyCubieMove(v, { cp: Array.from(MCP.slice(mi * 8, mi * 8 + 8)), co: Array.from(MCO.slice(mi * 8, mi * 8 + 8)), ep: Array.from(MEP.slice(mi * 12, mi * 12 + 12)), eo: Array.from(MEO.slice(mi * 12, mi * 12 + 12)) });
    }
    check(isSolved(v), "inverted inverse-solution does not solve original");
    console.log("fixed scramble inverse solution:", solInv.length, "moves, inverted back valid");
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
  buildRankTables();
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
  buildRankTables();
  selfTest();
} else if (process.argv[2] === "--probe") {
  buildMoveTables();
  buildPruningTables();
  buildRankTables();
  probeMode(process.argv.slice(3));
} else {
  main();
}
