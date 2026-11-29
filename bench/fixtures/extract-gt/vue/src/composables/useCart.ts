export class CartClient {
    withCurrency(c: string): this { return this; }
    checkout(id: string): boolean { return id.length > 0; }
}
export function useCart(): CartClient {
    return new CartClient();
}
