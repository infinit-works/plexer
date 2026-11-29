import { Tracked, Transport } from "./contracts";
export class HttpTransport implements Transport {
    send(payload: string): boolean {
        return payload.length > 0;
    }
}
export class FluentTarget {
    commit(id: string): boolean {
        return id.length > 0;
    }
}
@Tracked
export class FluentBuilder {
    private prefix = "";
    withPrefix(p: string): this {
        this.prefix = p;
        return this;
    }
    build(): FluentTarget {
        return new FluentTarget();
    }
}
export function createBuilder(): FluentBuilder {
    return new FluentBuilder();
}
