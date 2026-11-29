import { Box, BoxTarget, Transport } from "./contracts";
import { FluentTarget, createBuilder } from "./transports";
import { formatTag, metricNs } from "./barrel";
function runWithCallback(items: string[], cb: (s: string) => string): string[] {
    return items.map((x) => cb(x));
}
export async function orchestrate(t: Transport, unknownDep: any, tags: string[]): Promise<boolean> {
    // DecoyTransport.send("ignored") should never create an edge
    const box = new Box<BoxTarget>(new BoxTarget());
    box.unwrap().deliver("box");
    const built: FluentTarget = createBuilder().withPrefix("v1").build();
    built.commit("fluent");
    runWithCallback(tags, formatTag);
    metricNs.recordLatency(42);
    const lazy = await import("./lazy");
    lazy.runLazyTask("ok");
    unknownDep.send("trap");
    return t.send("cha");
}
