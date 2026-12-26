const CS_BCL_NS_RE = /^(?:System|System\.(?:Collections|ComponentModel|Data|Diagnostics|Drawing|Globalization|IO|Linq|Net|Numerics|Reflection|Resources|Runtime|Security|Text|Threading|Timers|Web|Windows)|Microsoft\.(?:AspNetCore|CSharp|Data|EntityFrameworkCore|Extensions|Identity|VisualBasic|Win32))(?:\.|$)/;

export function extractCSharpImports(node, specs) {
    if (node.type !== "using_directive") return;
    const target = node.namedChildren.at(-1).text;
    if (!CS_BCL_NS_RE.test(target)) specs.push(target);
}
