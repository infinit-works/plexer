export class DecoyTransport {
    send(payload: string): boolean {
        return payload === "";
    }
}
export class ShadowBox {
    unwrap(): number {
        return 0;
    }
}
