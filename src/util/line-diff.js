/** Line differences between two texts (Myers). */
function myersDiffOps(a, b, maxD) {
    const n = a.length;
    const m = b.length;
    if (n === 0 && m === 0) return [];
    if (n === 0) {
        if (m > maxD) return null;
        return b.map((_, bi) => ({ type: "insert", bi }));
    }
    if (m === 0) {
        if (n > maxD) return null;
        return a.map((_, ai) => ({ type: "delete", ai }));
    }
    const offset = maxD;
    const v = new Int32Array(2 * maxD + 1);
    const trace = [];
    let foundD = -1;

    for (let d = 0; d <= maxD; d++) {
        for (let k = -d; k <= d; k += 2) {
            let x;
            if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
                x = v[k + 1 + offset];
            } else {
                x = v[k - 1 + offset] + 1;
            }
            let y = x - k;
            while (x < n && y < m && a[x] === b[y]) {
                x++;
                y++;
            }
            v[k + offset] = x;
            if (x >= n && y >= m) {
                foundD = d;
                trace.push(v.slice(offset - d, offset + d + 1));
                break;
            }
        }
        if (foundD >= 0) break;
        trace.push(v.slice(offset - d, offset + d + 1));
    }
    if (foundD < 0) return null;

    const rev = [];
    let x = n;
    let y = m;
    for (let d = foundD; d > 0; d--) {
        const prevSlice = trace[d - 1];
        const prevOff = d - 1;
        const k = x - y;
        const prevK = (k === -d || (k !== d && prevSlice[k - 1 + prevOff] < prevSlice[k + 1 + prevOff]))
            ? k + 1
            : k - 1;
        const prevX = prevSlice[prevK + prevOff];
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) {
            rev.push({ type: "equal", ai: x - 1, bi: y - 1 });
            x--;
            y--;
        }
        if (x === prevX) {
            rev.push({ type: "insert", bi: prevY });
            y--;
        } else {
            rev.push({ type: "delete", ai: prevX });
            x--;
        }
    }
    while (x > 0 && y > 0) {
        rev.push({ type: "equal", ai: x - 1, bi: y - 1 });
        x--;
        y--;
    }
    rev.reverse();
    return rev;
}

/** The equal, deleted and inserted lines between two versions, or null when more than `maxD` lines differ. */
export function lineDiff(prevLines, curLines, maxD) {
    const prevLen = prevLines.length;
    const curLen = curLines.length;
    let pre = 0;
    while (pre < prevLen && pre < curLen && prevLines[pre] === curLines[pre]) pre++;
    let suf = 0;
    while (suf < (prevLen - pre) && suf < (curLen - pre) && prevLines[prevLen - 1 - suf] === curLines[curLen - 1 - suf]) suf++;

    const midA = prevLines.slice(pre, prevLen - suf);
    const midB = curLines.slice(pre, curLen - suf);
    const midOps = myersDiffOps(midA, midB, maxD);
    if (midOps === null) return null;

    const ops = [];
    for (let i = 0; i < pre; i++) {
        ops.push({ type: "equal", oldLine: i + 1, newLine: i + 1, text: curLines[i] });
    }
    let oldLn = pre + 1;
    let newLn = pre + 1;
    for (const op of midOps) {
        if (op.type === "equal") {
            ops.push({ type: "equal", oldLine: oldLn++, newLine: newLn++, text: midB[op.bi] });
        } else if (op.type === "delete") {
            ops.push({ type: "delete", oldLine: oldLn++, newLine: newLn, text: midA[op.ai] });
        } else {
            ops.push({ type: "insert", oldLine: oldLn, newLine: newLn++, text: midB[op.bi] });
        }
    }
    for (let i = 0; i < suf; i++) {
        ops.push({ type: "equal", oldLine: oldLn++, newLine: newLn++, text: curLines[curLen - suf + i] });
    }
    return ops;
}
