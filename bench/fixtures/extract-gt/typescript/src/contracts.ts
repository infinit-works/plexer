export function Tracked(target: any) { return target; }
export interface Transport {
    send(payload: string): boolean;
}
export class BoxTarget {
    deliver(msg: string): boolean {
        return msg.length > 0;
    }
}
export class Box<T> {
    constructor(private item: T) {}
    unwrap(): T {
        return this.item;
    }
}
