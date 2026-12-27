function stripJsonc(raw) {
    const out = [];
    let inString = false;
    for (let i = 0; i < raw.length; ) {
        const ch = raw[i];
        if (inString) {
            out.push(ch);
            if (ch === "\\" && i + 1 < raw.length) {
                out.push(raw[i + 1]);
                i += 2;
            } else {
                if (ch === '"') inString = false;
                i++;
            }
            continue;
        }
        if (ch === "/" && raw[i + 1] === "/") {
            i += 2;
            while (i < raw.length && raw[i] !== "\n") i++;
            continue;
        }
        if (ch === "/" && raw[i + 1] === "*") {
            i += 2;
            while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
            i += 2;
            continue;
        }
        if (ch === '"') inString = true;
        else if (ch === "}" || ch === "]") {
            for (let k = out.length - 1; k >= 0; k--) {
                if (!/^[ \t\r\n]*$/.test(out[k])) {
                    if (out[k] === ",") out[k] = "";
                    break;
                }
            }
        }
        out.push(ch);
        i++;
    }
    return out.join("");
}

export function parseJsonc(raw) {
    try {
        return JSON.parse(raw);
    } catch {
        return JSON.parse(stripJsonc(raw));
    }
}
