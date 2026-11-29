export class OrderService {
    submit(id: string): boolean { return id.length > 0; }
}
export function createOrderService(): OrderService {
    return new OrderService();
}
