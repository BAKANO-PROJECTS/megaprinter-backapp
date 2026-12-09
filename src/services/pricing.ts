/**
 * Precios de Megaprinter (pedido de Diego, 9-dic-2026): los precios publicados
 * son para pago en EFECTIVO o TRANSFERENCIA. Con tarjeta (Payphone) se suma un
 * 8% a todo el pedido. El total con recargo lo calcula siempre el backend: es
 * el monto que se cobra y el que se valida al confirmar con Payphone.
 */
export const CARD_SURCHARGE_RATE = 0.08;
export const CARD_SURCHARGE_LABEL = "8%";

const toCents = (value: number) => Math.round(value * 100) / 100;

/** Total a cobrar con tarjeta para un subtotal en efectivo o transferencia. */
export const cardTotal = (subtotal: number) => toCents(subtotal * (1 + CARD_SURCHARGE_RATE));

/** Subtotal, recargo y total segun la forma de pago. */
export function priceFor(subtotal: number, byCard: boolean) {
  const base = toCents(subtotal);
  const totalAmount = byCard ? cardTotal(base) : base;
  return { subtotalAmount: base, cardSurcharge: toCents(totalAmount - base), totalAmount };
}
