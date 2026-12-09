/**
 * Pruebas del bot de WhatsApp sin red ni Mongo: router real, catalogo fijo,
 * extractor por reglas (Gemini apagado) y dependencias falsas.
 *
 *   pnpm test:bot            (VERBOSE=1 para ver las conversaciones)
 */
import assert from "assert/strict";
import { BotProduct } from "../src/services/whatsappBot/catalog";
import { aiExtract, cleanAnswer, heuristicExtract, answerPricesAreReal } from "../src/services/whatsappBot/extractor";
import * as gemini from "../src/services/gemini.service";
import axios from "axios";
import { decideFromSale, paymentAttempts, settleCardPayment } from "../src/services/payphone.service";
import { applyTeamRules, keepsData, naturalize } from "../src/services/whatsappBot/voice";
import { BotDeps, BotState, CardCheck, OrderSummary, ReceiptOutcome, TurnResult, createInitialState, decideRoute, handleTurn, asksPartsQuote, inferDevice, partRequest, whatsappImageUrl } from "../src/services/whatsappBot/router";
import { builderBotHistory, latestUserMessage, phoneVariants, readMediaUrl, toE164, withImages } from "../src/controllers/whatsappBot.controller";
import { extractChoice, extractQuantity, detectPaymentMethod, wantsOptOut } from "../src/services/whatsappBot/intents";
import { estimateService } from "../src/services/whatsappBot/serviceCatalog";
import { lessonsForPrompt, reviewLesson } from "../src/services/whatsappBot/learning";
import { bannedPhrases, personaForPrompt } from "../src/services/whatsappBot/persona";
import { transcriptsForPrompt } from "../src/services/botLearning.service";

const CATALOG: BotProduct[] = [
  { id: "p1", name: "Laptop HP 15 Core i5 16GB RAM 512GB SSD", price: 649, originalPrice: 749, category: "Laptops", kind: "product", description: "Laptop para trabajo y estudio", specs: "Procesador: Intel Core i5; RAM: 16GB; Almacenamiento: 512GB SSD", imageUrl: "https://res.cloudinary.com/demo/image/upload/hp15.jpg" },
  { id: "p2", name: "Laptop Dell Inspiron Core i7 16GB RAM 1TB SSD", price: 899, originalPrice: null, category: "Laptops", kind: "product", description: "Rendimiento para diseño", specs: "Procesador: Intel Core i7; RAM: 16GB; Almacenamiento: 1TB SSD" },
  { id: "p3", name: "Impresora Epson L3250 tinta continua WiFi", price: 229, originalPrice: 259, category: "Impresoras", kind: "product", description: "Multifunción", specs: "Tipo: Tinta continua; Conectividad: WiFi" },
  { id: "p4", name: "Monitor AOC 24 pulgadas Full HD", price: 139, originalPrice: null, category: "Monitores", kind: "product", description: "Monitor IPS", specs: "Tamaño: 24 pulgadas; Resolución: 1920x1080" },
];

const account = (id: string, bankCode: string, bank: string, accountType: string, accountNumber: string) => ({
  id, bankCode, bank, accountType, accountNumber, accountHolder: "Selena Mendoza Marcillo", holderId: "1314709419", logoUrl: "",
});
const BANK = { ...account("b0", "pichincha", "Banco Pichincha", "corriente", "2100123456"), accountHolder: "Megaprinter S.A.", holderId: "0999999999001" };
const FOUR_BANKS = [
  account("b1", "guayaquil", "Banco Guayaquil", "de ahorros", "4386056"),
  account("b2", "pacifico", "Banco del Pacífico", "corriente", "8091250"),
  account("b3", "produbanco", "Produbanco", "de ahorros", "12040641835"),
  account("b4", "pichincha", "Banco Pichincha", "de ahorros", "2203005219"),
];

interface Fake {
  deps: BotDeps;
  created: BotState[];
  tickets: any[];
  receipts: Array<{ orderId: string; url: string }>;
}

function fakeDeps(options: { bank?: boolean; banks?: typeof FOUR_BANKS; card?: boolean; receipt?: ReceiptOutcome; orders?: OrderSummary[]; cardCheck?: CardCheck | null } = {}): Fake {
  const created: BotState[] = [];
  const receipts: Array<{ orderId: string; url: string }> = [];
  const tickets: any[] = [];
  return {
    created,
    receipts,
    tickets,
    deps: {
      loadCatalog: async () => CATALOG,
      extract: heuristicExtract,
      createOrder: async (state) => {
        created.push(JSON.parse(JSON.stringify(state)));
        const total = state.cart.reduce((sum, line) => sum + line.price * line.quantity, 0);
        return { orderId: `o${created.length}`, orderNumber: `MP-0000${created.length}`, total, paymentLink: state.paymentMethod === "card" ? "https://megaprinter.ec/pagar/tok" : "" };
      },
      receiveReceipt: async (orderId, url) => {
        receipts.push({ orderId, url });
        return options.receipt || { status: "stored", orderNumber: "MP-00001", total: 649, detectedAmount: 649, amountMatches: true, isReceipt: true };
      },
      findOrders: async () => options.orders || [],
      checkCardPayment: async () => (options.cardCheck === undefined ? null : options.cardCheck),
      createTicket: async (draft) => {
        tickets.push(draft);
        return { ticketNumber: `ST-0000${tickets.length}` };
      },
      banks: options.bank === false ? [] : options.banks || [BANK],
      cardEnabled: options.card !== false,
      supportPhone: "",
      storeUrl: "https://megaprinter.ec",
    },
  };
}

async function conversation(fake: Fake, messages: Array<string | { media: string }>, initial = createInitialState()) {
  let state = initial;
  const results: TurnResult[] = [];
  for (const entry of messages) {
    const input = typeof entry === "string" ? { message: entry } : { message: "", mediaUrl: entry.media };
    const result = await handleTurn(state, input, fake.deps);
    if (process.env.VERBOSE) console.log(`  👤 ${typeof entry === "string" ? entry : "[imagen]"}\n  🤖 ${result.reply.replace(/\n/g, "\n     ")}  [${result.decision} · ${result.step}]\n`);
    results.push(result);
    state = result.state;
  }
  return results;
}

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed += 1;
    console.log(`✅ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`❌ ${name}\n   ${error instanceof Error ? error.message : error}`);
  }
}

async function main() {
  await test("compra completa por transferencia: datos bancarios y comprobante", async () => {
    const fake = fakeDeps();
    const results = await conversation(fake, [
      "hola",
      "busco una impresora de tinta continua",
      "1",
      "Ana Pérez",
      "ana@correo.com",
      "Av. 9 de Octubre 123, Guayaquil",
      "transferencia",
      "si",
      { media: "https://files.builderbot.app/tmp/abc.jpg" },
    ]);
    const [, search, chosen, , , , payment, confirmed, receipt] = results;
    assert.equal(search.decision, "R8:catalogo_impresoras", "una impresora muestra todo el catálogo de impresoras");
    assert.match(search.reply, /Epson L3250/);
    assert.equal(chosen.state.cart[0].productId, "p3");
    assert.equal(payment.step, "confirm");
    assert.match(payment.reply, /Transferencia bancaria/);
    assert.equal(confirmed.intent, "orden_creada");
    assert.equal(confirmed.route, "checkoutTransfer");
    assert.equal(payment.route, "confirmOrder");
    assert.equal(receipt.route, "receiptReceived");
    assert.match(confirmed.reply, /2100123456/);
    assert.match(confirmed.reply, /comprobante/);
    assert.equal(confirmed.paymentLink, "");
    assert.equal(fake.created[0].paymentMethod, "transfer");
    assert.equal(fake.created[0].customerEmail, "ana@correo.com");
    assert.equal(receipt.intent, "comprobante_recibido");
    assert.deepEqual(fake.receipts[0], { orderId: "o1", url: "https://files.builderbot.app/tmp/abc.jpg" });
  });

  await test("compra con tarjeta: devuelve el link de pago", async () => {
    const fake = fakeDeps();
    const results = await conversation(fake, ["laptop i7", "si", "Luis Mora", "luis@mail.com", "retiro", "tarjeta", "sí"]);
    const last = results.at(-1)!;
    assert.equal(results[0].state.options.length, 1);
    assert.equal(last.intent, "orden_creada");
    assert.equal(last.route, "checkoutCard");
    assert.equal(last.paymentLink, "https://megaprinter.ec/pagar/tok");
    assert.match(last.reply, /pagar\/tok/);
    // 9-dic-2026: con tarjeta se suma el 8% y se dice en el resumen y en el link.
    assert.match(results[5].reply, /Con tarjeta: \*\$970\.92\* \(incluye 8%/, "Dell $899 + 8%");
    assert.match(last.reply, /incluye 8% por pago con tarjeta/);
    assert.equal(fake.created[0].address, "Retiro en tienda");
    assert.equal(fake.created[0].cart[0].productId, "p2");
  });

  await test("varias cuentas: pregunta el banco SIN mandar los números y envía solo la elegida", async () => {
    const fake = fakeDeps({ banks: FOUR_BANKS });
    const results = await conversation(fake, ["monitor", "1", "Eva Ruiz", "eva@mail.com", "Quito", "transferencia", "3", "si"]);
    const ask = results[5];
    assert.equal(ask.step, "bank");
    assert.match(ask.reply, /A qué banco te queda mejor transferir\?[\s\S]*Banco Guayaquil[\s\S]*Produbanco/);
    for (const bank of FOUR_BANKS) assert.doesNotMatch(ask.reply, new RegExp(bank.accountNumber), "no manda números de cuenta al preguntar");
    assert.match(results[6].reply, /Transferencia bancaria · Produbanco/);
    const done = results[7];
    assert.equal(done.route, "checkoutTransfer");
    assert.match(done.reply, /12040641835/);
    assert.doesNotMatch(done.reply, /4386056|8091250|2203005219/, "solo la cuenta elegida");
    assert.equal(fake.created[0].bankId, "b3");
  });

  await test("nombrar el banco elige transferencia y esa cuenta", async () => {
    const results = await conversation(fakeDeps({ banks: FOUR_BANKS }), ["monitor", "1", "Eva Ruiz", "eva@mail.com", "Quito", "te pago por pichincha"]);
    assert.equal(results.at(-1)!.state.paymentMethod, "transfer");
    assert.equal(results.at(-1)!.state.bankId, "b4");
    assert.equal(results.at(-1)!.step, "confirm");
  });

  await test("'Guayaquil' en la dirección o 'Pichincha' como provincia no eligen banco", async () => {
    const results = await conversation(fakeDeps({ banks: FOUR_BANKS }), ["monitor", "1", "Eva Ruiz", "eva@mail.com", "Av. 9 de Octubre, Guayaquil"]);
    assert.equal(results.at(-1)!.state.bankId, "");
    const quito = await conversation(fakeDeps({ banks: FOUR_BANKS }), ["monitor", "1", "Eva Ruiz", "eva@mail.com", "Calle Larga, Quito, Pichincha"]);
    assert.equal(quito.at(-1)!.state.bankId, "");
    assert.equal(quito.at(-1)!.step, "payment");
  });

  await test("en el paso de banco, 'guayaquil' sí es Banco Guayaquil", async () => {
    const results = await conversation(fakeDeps({ banks: FOUR_BANKS }), ["monitor", "1", "Eva Ruiz", "eva@mail.com", "retiro", "transferencia", "guayaquil"]);
    assert.equal(results.at(-1)!.state.bankId, "b1");
  });

  await test("sin cuenta bancaria configurada no ofrece transferencia", async () => {
    const fake = fakeDeps({ bank: false });
    const results = await conversation(fake, ["monitor", "1", "Eva Ruiz", "eva@mail.com", "Quito centro norte"]);
    assert.equal(results.at(-1)!.step, "confirm");
    assert.match(results.at(-1)!.reply, /Tarjeta/);
    assert.doesNotMatch(results.at(-1)!.reply, /¿Cómo prefieres pagar/);
  });

  await test("sin ningún método de pago, el pedido queda para un asesor", async () => {
    const fake = fakeDeps({ bank: false, card: false });
    const results = await conversation(fake, ["monitor", "1", "Eva Ruiz", "eva@mail.com", "Quito centro norte", "si"]);
    assert.equal(results.at(-1)!.intent, "orden_creada");
    assert.match(results.at(-1)!.reply, /persona del equipo/);
    assert.equal(results.at(-1)!.route, "checkoutAdvisor");
  });

  await test("todos los datos en un mensaje no rompen el orden de preguntas", async () => {
    const fake = fakeDeps();
    const results = await conversation(fake, ["impresora epson", "1", "Carla Vera", "mi correo es carla@x.com y pago por transferencia"]);
    assert.equal(results.at(-1)!.state.customerEmail, "carla@x.com");
    assert.equal(results.at(-1)!.state.paymentMethod, "transfer");
    assert.equal(results.at(-1)!.step, "address");
  });

  await test("nombre y correo en el mismo mensaje", async () => {
    const results = await conversation(fakeDeps(), ["monitor", "1", "Luis Mora luis@mail.com"]);
    assert.equal(results.at(-1)!.state.customerName, "Luis Mora");
    assert.equal(results.at(-1)!.state.customerEmail, "luis@mail.com");
    assert.equal(results.at(-1)!.step, "address");
  });

  await test("correo cuando se pedía el nombre: se guarda y vuelve a pedir el nombre", async () => {
    const results = await conversation(fakeDeps(), ["monitor", "1", "luis@mail.com"]);
    assert.equal(results.at(-1)!.state.customerEmail, "luis@mail.com");
    assert.equal(results.at(-1)!.step, "name");
    assert.doesNotMatch(results.at(-1)!.reply, /No encontré/);
  });

  await test("saludo después de una orden empieza conversación nueva", async () => {
    const results = await conversation(fakeDeps(), ["monitor", "1", "Eva Ruiz", "eva@mail.com", "Quito", "transferencia", "si", "hola"]);
    assert.equal(results.at(-1)!.decision, "R9:saludo");
    assert.equal(results.at(-1)!.step, "idle");
    assert.doesNotMatch(results.at(-1)!.reply, /comprobante/);
  });

  await test("decir 'no' en el resumen permite cambiar un dato", async () => {
    const fake = fakeDeps();
    const results = await conversation(fake, ["monitor", "1", "Eva Ruiz", "eva@mail.com", "Quito", "tarjeta", "no", "otro@mail.com"]);
    assert.equal(results[6].decision, "R7:pedir_cambio");
    assert.equal(results[7].state.customerEmail, "otro@mail.com");
    assert.equal(results[7].step, "confirm");
    assert.equal(fake.created.length, 0);
  });

  await test("estilo Mila: ningún mensaje lleva ¿ ni ¡ al inicio", async () => {
    const fake = fakeDeps({ banks: FOUR_BANKS });
    const results = await conversation(fake, ["hola", "monitor", "1", "Eva Ruiz", "eva@mail.com", "Quito", "transferencia", "2", "no", "si", "si"]);
    for (const result of results) assert.doesNotMatch(result.reply, /[¿¡]/, result.decision);
    assert.match(results[0].reply, /^Hola! Te saluda \*Mila\* 🤖, el chatbot de \*Megaprinter\* y tu agente para lo que necesites\. Aquí estoy para ayudarte siempre![\s\S]*Servicio técnico[\s\S]*Suministros/);
  });

  await test("transparencia: si preguntan si es un bot, dice que sí", async () => {
    for (const question of ["eres un bot?", "hablo con una persona o con un robot?", "eres real?", "estoy hablando con una ia?"]) {
      const result = (await conversation(fakeDeps(), [question]))[0];
      assert.equal(result.decision, "R2:soy_un_bot", question);
      assert.match(result.reply, /Sí, soy un bot 🤖[\s\S]*\*asesor\*/);
    }
    assert.equal((await conversation(fakeDeps(), ["quiero hablar con un asesor"]))[0].route, "human");
    const on = { bank: true, cardEnabled: true };
    assert.equal(decideRoute(null, { message: "hablo con una persona?" }, on).route, "conversation");
    assert.equal(decideRoute(null, { message: "quiero hablar con una persona" }, on).route, "human");
    assert.equal(keepsData("Sí, soy un bot 🤖", "Claro, te ayudo 😊"), false, "la IA no puede borrar que es un bot");
  });

  await test("fuera de tema (política de Meta): no responde y vuelve a Megaprinter", async () => {
    const fake = fakeDeps();
    fake.deps.extract = async () => ({ intent: "fuera_de_tema", items: [], remove: [], searchQuery: "", suggestions: [], source: "ai" });
    const result = (await conversation(fake, ["hazme la tarea de historia"]))[0];
    assert.equal(result.decision, "R8:fuera_de_tema");
    assert.match(result.reply, /Megaprinter/);
  });

  await test("'no me escribas' se respeta y se confirma", async () => {
    const result = (await conversation(fakeDeps(), ["por favor no me escribas más"]))[0];
    assert.equal(result.decision, "R0:no_escribir");
    assert.equal(result.state.optOut, true);
    assert.equal(wantsOptOut("hola, busco una laptop"), false);
  });

  await test("'pagado' con tarjeta: Mila verifica con Payphone y responde según el estado real", async () => {
    const check = (outcome: CardCheck["outcome"]): CardCheck => ({ outcome, orderNumber: "MP-00020", total: 649, paymentLink: "https://megaprinter.ec/pagar/tok" });
    const paid = (await conversation(fakeDeps({ cardCheck: check("paid_now") }), ["ya pagué"]))[0];
    assert.equal(paid.decision, "R3:pago_confirmado");
    assert.match(paid.reply, /\$649\.00[\s\S]*MP-00020[\s\S]*confirmado/);
    const again = (await conversation(fakeDeps({ cardCheck: check("already_paid") }), ["pagado"]))[0];
    assert.equal(again.decision, "R3:pago_ya_confirmado");
    const pending = (await conversation(fakeDeps({ cardCheck: check("pending") }), ["listo pagué"]))[0];
    assert.equal(pending.decision, "R3:pago_pendiente");
    assert.match(pending.reply, /pagar\/tok/);
    const rejected = (await conversation(fakeDeps({ cardCheck: check("rejected") }), ["pagado"]))[0];
    assert.equal(rejected.decision, "R3:pago_rechazado");
    const mismatch = (await conversation(fakeDeps({ cardCheck: check("mismatch") }), ["pagado"]))[0];
    assert.equal(mismatch.route, "human");
    // Pedido por transferencia: "ya pagué" pide el comprobante, no consulta Payphone.
    const transfer = await conversation(fakeDeps({ cardCheck: check("pending") }), ["monitor", "1", "Eva Ruiz", "eva@mail.com", "Quito", "transferencia", "si", "ya pagué"]);
    assert.equal(transfer.at(-1)!.decision, "R3:pedir_comprobante");
  });

  await test("Payphone: confirma el intento aprobado (aunque sea viejo) y no toca lo pendiente", async () => {
    assert.equal(decideFromSale({ found: false }), "pending");
    assert.equal(decideFromSale({ found: true, statusCode: 3, transactionId: 99 }), "confirm");
    assert.equal(decideFromSale({ found: true, statusCode: 2 }), "rejected");
    assert.equal(decideFromSale({ found: true, statusCode: 1, transactionId: 5 }), "pending");
    assert.deepEqual(paymentAttempts({ clientTransactionId: "C", clientTransactionIds: ["A", "B"] }), ["C", "B", "A"]);

    const originalGet = axios.get;
    const originalPost = axios.post;
    const confirms: string[] = [];
    process.env.PAYPHONE_TOKEN = process.env.PAYPHONE_TOKEN || "test";
    const makeOrder = () => ({ source: "payphone", status: "pending", totalAmount: 649, clientTransactionId: "C", clientTransactionIds: ["A", "B"], saves: 0, async save() { this.saves += 1; } });
    try {
      // Pagó en el intento "A" (viejo); "C" y "B" no existen en Payphone.
      (axios as any).get = async (url: string) =>
        url.endsWith("/A") ? { status: 200, data: { statusCode: 3, transactionStatus: "Approved", transactionId: 777 } } : { status: 404, data: { message: "No existe", errorCode: 1 } };
      (axios as any).post = async (_url: string, body: any) => {
        confirms.push(body.clientTxId);
        return { data: { statusCode: 3, transactionStatus: "Approved", transactionId: 777, amount: 64900 } };
      };
      const order: any = makeOrder();
      assert.equal(await settleCardPayment(order), "paid_now");
      assert.equal(order.status, "paid");
      assert.equal(order.payphoneTransactionId, 777);
      assert.deepEqual(confirms, ["A"]);
      assert.equal(await settleCardPayment(order), "already_paid", "segundo 'pagado' no vuelve a confirmar");
      assert.equal(confirms.length, 1);

      // Monto distinto: no queda pagado.
      (axios as any).post = async () => ({ data: { statusCode: 3, transactionId: 777, amount: 100 } });
      const cheap: any = makeOrder();
      assert.equal(await settleCardPayment(cheap), "mismatch");
      assert.equal(cheap.status, "pending");

      // Todavía no paga: el pedido queda intacto.
      (axios as any).get = async () => ({ status: 404, data: { message: "No existe", errorCode: 1 } });
      const untouched: any = makeOrder();
      assert.equal(await settleCardPayment(untouched), "pending");
      assert.equal(untouched.status, "pending");
      assert.equal(untouched.saves, 0);
    } finally {
      (axios as any).get = originalGet;
      (axios as any).post = originalPost;
    }
  });

  await test("'tarjeta' en el resumen no busca productos ni agrega nada", async () => {
    const fake = fakeDeps({ bank: false });
    const results = await conversation(fake, ["monitor", "1", "Eva Ruiz", "eva@mail.com", "retiro", "tarjeta", "si"]);
    assert.equal(results[4].step, "confirm", "con un solo método pasa directo al resumen");
    assert.equal(results[5].decision, "R6:pago");
    assert.equal(results[5].state.cart.length, 1);
    assert.equal(results[6].intent, "orden_creada");
    assert.equal(fake.created[0].cart.length, 1);
    const off = (await conversation(fakeDeps({ bank: false }), ["monitor", "1", "Eva Ruiz", "eva@mail.com", "retiro", "transferencia"])).at(-1)!;
    assert.equal(off.decision, "R6:pago_no_disponible");
    assert.match(off.reply, /tarjeta/);
  });

  await test("'también una impresora' al pedir el nombre agrega otro producto", async () => {
    const results = await conversation(fakeDeps(), ["monitor", "1", "también una impresora", "1", "Lucía Vega"]);
    assert.equal(results[2].decision, "R8:busqueda");
    assert.equal(results[2].state.customerName, "");
    assert.equal(results[3].state.cart.length, 2);
    assert.equal(results[4].state.customerName, "Lucía Vega");
  });

  await test("link de tarjeta pide volver con 'pagado' y la captura del pago se verifica", async () => {
    const created = (await conversation(fakeDeps({ bank: false }), ["monitor", "1", "Eva Ruiz", "eva@mail.com", "retiro", "si"])).at(-1)!;
    assert.match(created.reply, /regresa aquí y escríbeme \*pagado\*[\s\S]*captura del pago/);
    const check: CardCheck = { outcome: "paid_now", orderNumber: "MP-00030", total: 90, paymentLink: "https://megaprinter.ec/pagar/t" };
    const screenshot = (await conversation(fakeDeps({ receipt: { status: "no_order" }, cardCheck: check }), [{ media: "https://x/captura.png" }]))[0];
    assert.equal(screenshot.decision, "R3:pago_confirmado");
  });

  await test("'mi pedido' muestra enviado con guía y el link de seguimiento", async () => {
    const orders: OrderSummary[] = [{ id: "s", orderNumber: "MP-00031", status: "shipped", source: "payphone", total: 90, transferStatus: "", paymentLink: "", carrier: "Servientrega", trackingNumber: "SV123", trackingUrl: "https://megaprinter.ec/pedido/t", createdAt: new Date() }];
    const result = (await conversation(fakeDeps({ orders }), ["estado de mi pedido"]))[0];
    assert.match(result.reply, /enviado 🚚 · guía Servientrega SV123[\s\S]*megaprinter\.ec\/pedido\/t/);
  });

  await test("servicio técnico: pide equipo, problema y al final el nombre, muestra precio y crea ticket al confirmar", async () => {
    const fake = fakeDeps();
    const results = await conversation(fake, ["necesito servicio técnico", "1", "no imprime, sale con rayas", "Juan Pérez", "si"]);
    assert.equal(results[0].step, "ticket_device");
    assert.match(results[0].reply, /Impresora[\s\S]*Laptop/);
    assert.equal(results[1].step, "ticket_issue");
    assert.equal(results[2].step, "ticket_name", "el nombre va al final");
    const summary = results[3];
    assert.equal(summary.step, "ticket_confirm");
    assert.match(summary.reply, /Servicio técnico[\s\S]*Impresora[\s\S]*no imprime[\s\S]*diagnóstico es sin costo/);
    assert.doesNotMatch(summary.reply, /\$/, "el bot no da precios de reparación (Johnny, 15-oct)");
    const done = results[4];
    assert.equal(done.decision, "R10:ticket_creado");
    assert.equal(done.route, "human");
    assert.match(done.reply, /ST-00001[\s\S]*En breve un asesor tomará el chat/);
    assert.equal(fake.tickets[0].device, "impresora");
    assert.equal(fake.tickets[0].estimate.priceMin, 20);
    assert.equal(decideRoute(summary.state, { message: "sí" }, { bank: true, cardEnabled: true }).route, "human", "/brain manda el sí al flujo de asesor");
  });

  await test("servicio técnico con todo en el primer mensaje va directo al resumen", async () => {
    const fake = fakeDeps();
    const results = await conversation(fake, ["mi laptop está muy lenta, necesito formatear", "Eva Ruiz"]);
    assert.equal(results[0].step, "ticket_name");
    assert.equal(results[1].step, "ticket_confirm", "ya sabía el equipo y el problema");
    assert.match(results[1].reply, /Laptop[\s\S]*formatear/);
  });

  await test("'servicio técnico para mi impresora' no es la descripción; 'no imprime' en el resumen es detalle, no un 'no'", async () => {
    const fake = fakeDeps();
    const results = await conversation(fake, ["necesito servicio técnico para mi impresora", "no imprime, sale con rayas", "Juan Pérez", "no enciende a veces", "si"]);
    assert.equal(results[0].state.ticket.device, "impresora");
    assert.equal(results[0].state.ticket.issue, "", "todavía no contó el problema");
    assert.equal(results[0].step, "ticket_issue");
    assert.equal(results[2].step, "ticket_confirm");
    assert.equal(results[3].decision, "R10:ticket_mas_detalle", "'no enciende…' agrega detalle, no corrige");
    assert.equal(results[4].decision, "R10:ticket_creado");
    const corrected = await conversation(fakeDeps(), ["necesito servicio técnico", "2", "pantalla rota", "Eva Ruiz", "no"]);
    // En produccion "No" al resumen era "no lo registres": se cancela, no se vuelve a pedir el problema.
    assert.equal(corrected.at(-1)!.decision, "R10:ticket_cancelado");
    assert.equal(corrected.at(-1)!.step, "idle");
  });

  await test("suministros: pide el detalle y crea la solicitud sin precio", async () => {
    const fake = fakeDeps();
    const results = await conversation(fake, ["necesito tinta", "tinta negra para Epson L3250", "Carla Vera", "sí"]);
    assert.equal(results[2].step, "ticket_confirm");
    assert.match(results[2].reply, /Suministros[\s\S]*Epson L3250[\s\S]*cotizamos/);
    assert.equal(results[3].route, "human");
    assert.equal(fake.tickets[0].type, "suministros");
  });

  await test("tintas: ofrece las del catálogo con link y 'cotizar' registra la que no está", async () => {
    const INKS: BotProduct[] = [
      ...CATALOG,
      { id: "t1", name: "Tintas 544", price: 38, originalPrice: 40, category: "Tintas Originales", kind: "product", description: "Para Epson EcoTank L1110, L3210, L3250", specs: "Contenido: 65 ml" },
      { id: "t2", name: "Tintas 664", price: 33, originalPrice: 35, category: "Tintas Originales", kind: "product", description: "Para Epson L210, L355, L380", specs: "Contenido: 70 ml" },
    ];
    const fake = fakeDeps();
    fake.deps.loadCatalog = async () => INKS;
    const all = (await conversation(fake, ["necesito tinta"]))[0];
    assert.equal(all.decision, "R10:tintas");
    assert.match(all.reply, /Tintas 664[\s\S]*Tintas 544[\s\S]*\/products\?category=tintas-originales[\s\S]*\*cotizar\*/);
    const exact = (await conversation(fake, ["tinta para mi L3250"]))[0];
    assert.match(exact.reply, /Sí tenemos[\s\S]*Tintas 544/);
    assert.doesNotMatch(exact.reply, /Tintas 664/);
    const real = await conversation(fake, ["Tenia una tinta cyan por retirar 748xxl", "cotizar", "Zuleika Wan", "sí"]);
    assert.match(real[0].reply, /No tengo la \*748XXL\*[\s\S]*Tintas 544/);
    assert.equal(real[1].step, "ticket_name", "ya contó qué tinta: solo falta el nombre");
    assert.equal(real[2].step, "ticket_confirm");
    assert.match(real[2].reply, /748xxl/);
    assert.equal(fake.tickets[0].type, "suministros");
    const pick = await conversation(fake, ["hola", "6", "2"]);
    assert.equal(pick[1].decision, "R10:menu_tintas");
    assert.equal(pick[2].state.ticket.type, "", "elegir una tinta deja la solicitud");
    const toner = (await conversation(fake, ["necesito toner para HP 85A"]))[0];
    assert.equal(toner.decision, "R10:suministros", "tóner se cotiza");
  });

  await test("'impresora de tinta continua' busca productos, no suministros; 'no funciona el link' no es servicio", async () => {
    const product = (await conversation(fakeDeps(), ["busco impresora de tinta continua"]))[0];
    assert.equal(product.decision, "R8:catalogo_impresoras");
    const link = (await conversation(fakeDeps(), ["no funciona el link de pago"]))[0];
    assert.doesNotMatch(link.decision, /R10/);
  });

  await test("el catálogo completo es la última opción de la lista", async () => {
    const results = await conversation(fakeDeps(), ["laptop", "3"]);
    assert.match(results[0].reply, /\*3\.\* 📚 Ver el catálogo completo[\s\S]*\*asesor\*/);
    assert.equal(results[1].decision, "R5:catalogo_completo");
    assert.equal(results[1].state.cart.length, 0);
  });

  await test("precio referencial: catálogo primero, luego tabla de Ecuador", () => {
    assert.equal(estimateService("impresora", "parpadean las luces").priceMax, 20);
    assert.equal(estimateService("laptop", "se rompió la pantalla").priceMin, 60);
    assert.equal(estimateService("pc", "no prende").label, "No enciende (fuente o placa)");
    const withCatalog = estimateService("impresora", "mantenimiento", [{ id: "s1", name: "Mantenimiento de impresora", price: 18, originalPrice: null, category: "Servicio técnico", kind: "service", description: "", specs: "" }]);
    assert.equal(withCatalog.priceSource, "catalogo");
    assert.equal(withCatalog.priceMin, 18);
  });

  await test("pedir asesor deriva con intencion dudas", async () => {
    const result = (await conversation(fakeDeps(), ["quiero hablar con un asesor"]))[0];
    assert.equal(result.intent, "dudas");
    assert.equal(result.route, "human");
  });

  await test("catálogo responde con resumen por categoría", async () => {
    const result = (await conversation(fakeDeps(), ["catálogo"]))[0];
    assert.equal(result.intent, "menu");
    assert.equal(result.route, "catalog");
    assert.match(result.reply, /Laptops\*: 2 modelos desde \$649\.00/);
  });

  await test("comprobante sin pedido pendiente pide el número de pedido", async () => {
    const result = (await conversation(fakeDeps({ receipt: { status: "no_order" } }), [{ media: "https://x/y.jpg" }]))[0];
    assert.equal(result.decision, "R1:comprobante_sin_pedido");
    assert.match(result.reply, /MP-/);
  });

  const image = (extra: Partial<Extract<ReceiptOutcome, { status: "image" }>>): ReceiptOutcome => ({
    status: "image", kind: "product", description: "una impresora Epson L3250", searchQuery: "impresora epson l3250", productIds: [], exactMatch: false, ...extra,
  });

  await test("foto o captura de IG de un producto que SÍ tenemos", async () => {
    const result = (await conversation(fakeDeps({ receipt: image({ productIds: ["p3"], exactMatch: true }) }), [{ media: "https://x/ig.jpg" }]))[0];
    assert.equal(result.decision, "R1:foto_producto_exacto");
    assert.match(result.reply, /Sí lo tenemos![\s\S]*Epson L3250/);
    assert.equal(result.state.options.length, 1);
  });

  await test("foto de un modelo que no tenemos: muestra los parecidos", async () => {
    const result = (await conversation(fakeDeps({ receipt: image({ description: "una laptop Dell XPS", productIds: ["p2", "p1"] }) }), [{ media: "https://x/f.jpg" }]))[0];
    assert.equal(result.decision, "R1:foto_producto_parecido");
    assert.match(result.reply, /no lo tengo en tienda/);
    assert.equal(result.state.options[0].productId, "p2");
  });

  await test("foto de algo que no vendemos: ofrece cotizar con un asesor", async () => {
    const result = (await conversation(fakeDeps({ receipt: image({ description: "un plotter HP DesignJet", searchQuery: "plotter designjet" }) }), [{ media: "https://x/f.jpg" }]))[0];
    assert.equal(result.decision, "R1:foto_producto_sin_stock");
    assert.match(result.reply, /asesor/);
  });

  await test("imagen que no es comprobante con transferencia pendiente: NO se guarda como pago", async () => {
    const fake = fakeDeps({ receipt: image({ kind: "other", description: "un gato", pendingOrderNumber: "MP-00007" }) });
    const result = (await conversation(fake, [{ media: "https://x/gato.jpg" }]))[0];
    assert.equal(result.decision, "R1:imagen");
    assert.notEqual(result.intent, "comprobante_recibido");
    assert.match(result.reply, /MP-00007/);
  });

  await test("videos no se procesan; un audio que no se pudo escuchar pide repetirlo", async () => {
    const video = (await conversation(fakeDeps({ receipt: { status: "video" } }), [{ media: "https://x/v.mp4" }]))[0];
    assert.match(video.reply, /no puedo ver videos[\s\S]*foto o captura/);
    const audio = (await conversation(fakeDeps({ receipt: { status: "audio" } }), [{ media: "https://x/a.ogg" }]))[0];
    assert.match(audio.reply, /escuchar bien tu audio/);
    const noUrl = await handleTurn(createInitialState(), { message: "", mediaWithoutUrl: true, mediaEvent: "video" }, fakeDeps().deps);
    assert.equal(noUrl.decision, "R0:video_sin_url");
  });

  await test("historial de BuilderBot como contexto para la IA", () => {
    const text = builderBotHistory('[{"role":"user","content":"hola"},{"role":"assistant","content":"¿qué buscas?"},{"role":"user","content":"laptop"}]');
    assert.equal(text, "Cliente: hola\nBot: ¿qué buscas?\nCliente: laptop");
    assert.equal(builderBotHistory("{history}"), "");
    assert.equal(builderBotHistory(undefined), "");
  });

  await test("monto distinto en el comprobante se avisa al cliente", async () => {
    const fake = fakeDeps({ receipt: { status: "stored", orderNumber: "MP-00009", total: 649, detectedAmount: 300, amountMatches: false, isReceipt: true } });
    const result = (await conversation(fake, [{ media: "https://x/y.jpg" }]))[0];
    assert.match(result.reply, /\$300\.00/);
    assert.equal(result.intent, "comprobante_recibido");
  });

  await test("número de pedido de la web asocia el chat a ese pedido", async () => {
    const orders: OrderSummary[] = [{ id: "web1", orderNumber: "MP-00042", status: "pending", source: "transfer", total: 229, transferStatus: "awaiting_receipt", paymentLink: "", createdAt: new Date() }];
    const fake = fakeDeps({ orders });
    const results = await conversation(fake, ["mi pedido es el MP-42", { media: "https://x/r.png" }]);
    assert.equal(results[0].decision, "R3:pedido_por_numero");
    assert.equal(fake.receipts[0].orderId, "web1");
  });

  await test("consultar pedidos lista el estado de la transferencia", async () => {
    const orders: OrderSummary[] = [{ id: "a", orderNumber: "MP-00003", status: "pending", source: "transfer", total: 139, transferStatus: "in_review", paymentLink: "", createdAt: new Date() }];
    const result = (await conversation(fakeDeps({ orders }), ["cuál es el estado de mi pedido"]))[0];
    assert.equal(result.intent, "consultar_pedido");
    assert.equal(result.route, "searchOrder");
    assert.match(result.reply, /comprobante en revisión/);
  });

  await test("después de la orden, 'ya transferí' pide la foto del comprobante", async () => {
    const fake = fakeDeps();
    const results = await conversation(fake, ["monitor", "1", "Eva Ruiz", "eva@mail.com", "Quito", "transferencia", "si", "ya transferí"]);
    assert.equal(results.at(-1)!.decision, "R3:pedir_comprobante");
    assert.equal(results.at(-1)!.route, "awaitingReceipt");
  });

  await test("vaciar carrito", async () => {
    const results = await conversation(fakeDeps(), ["monitor", "1", "vaciar carrito"]);
    assert.equal(results.at(-1)!.state.cart.length, 0);
  });

  await test("extractor con Gemini: valida refs, correo, pago y precios", async () => {
    const original = gemini.geminiJson;
    const context = { stage: "idle", lastQuestion: "", cart: [], history: "", catalog: CATALOG };
    try {
      (gemini as any).geminiJson = async () => ({
        intent: "comprar", items: [{ ref: 1, quantity: 2 }, { ref: 99, quantity: 1 }], remove: [], searchQuery: "",
        suggestions: [0, 42], customerName: "Ana", customerEmail: "no-es-correo", address: null, paymentMethod: "bitcoin", answer: "",
      });
      const buy = await aiExtract("quiero 2 dell", context);
      assert.deepEqual(buy.items, [{ productId: "p2", quantity: 2 }]);
      assert.deepEqual(buy.suggestions, ["p1"]);
      assert.equal(buy.customerEmail, undefined);
      assert.equal(buy.paymentMethod, undefined);

      (gemini as any).geminiJson = async () => ({ intent: "pregunta", items: [], suggestions: [0, 1], answer: "La *Dell* trae 1TB SSD por $899.00" });
      assert.match((await aiExtract("cual trae mas disco", context)).answer || "", /1TB/);
      (gemini as any).geminiJson = async () => ({ intent: "pregunta", items: [], suggestions: [], answer: "La Dell cuesta $799.00" });
      assert.equal((await aiExtract("precio dell", context)).answer, undefined);

      (gemini as any).geminiJson = async () => null;
      assert.equal((await aiExtract("hola", context)).source, "heuristic");
    } finally {
      (gemini as any).geminiJson = original;
    }
  });

  await test("pregunta respondida por IA muestra opciones numeradas", async () => {
    const fake = fakeDeps();
    fake.deps.extract = async () => ({ intent: "pregunta", items: [], remove: [], searchQuery: "", suggestions: ["p2", "p1"], answer: "Para diseño te recomiendo la *Dell i7* por su 1TB SSD.", source: "ai" });
    const result = (await conversation(fake, ["cual me sirve para diseño"]))[0];
    assert.equal(result.decision, "R8:pregunta_con_opciones");
    assert.match(result.reply, /Para diseño[\s\S]*\*1\.\* Laptop Dell/);
    assert.equal(result.state.options[0].productId, "p2");
  });

  await test("/brain solo devuelve las 5 rutas que tienen flujo en BuilderBot", () => {
    const messages = ["hola", "catálogo", "asesor", "mi pedido", "MP-12", "eres un bot?", "hazme la tarea", ""];
    for (const message of messages) {
      for (const stage of ["idle", "confirm", "ordered"] as const) {
        for (const paymentMethod of ["card", "transfer", null] as const) {
          const route = decideRoute({ ...createInitialState(), stage, paymentMethod }, { message, mediaUrl: message ? undefined : "https://x/f.jpg" }, { bank: false, cardEnabled: false }).route;
          assert.ok(["conversation", "catalog", "checkoutCard", "checkoutTransfer", "human"].includes(route), `${message} → ${route}`);
        }
      }
    }
  });

  await test("/brain decide la ruta sin tocar el pedido", () => {
    const on = { bank: true, cardEnabled: true };
    const confirmCard = { ...createInitialState(), stage: "confirm" as const, paymentMethod: "card" as const, cart: [{ productId: "p1", name: "HP", price: 649, quantity: 1 }] };
    assert.equal(decideRoute(null, { message: "hola" }, on).route, "conversation");
    assert.equal(decideRoute(null, { message: "quiero ver el catálogo" }, on).route, "catalog");
    assert.equal(decideRoute(null, { message: "quiero hablar con un asesor" }, on).route, "human");
    assert.equal(decideRoute(null, { message: "cuál es el estado de mi pedido" }, on).route, "conversation");
    assert.equal(decideRoute(null, { message: "", mediaUrl: "https://x/y.jpg" }, on).route, "checkoutTransfer");
    assert.equal(decideRoute(null, { message: "", mediaEvent: true }, on).route, "checkoutTransfer");
    assert.equal(decideRoute(confirmCard, { message: "sí" }, on).route, "checkoutCard");
    // El "sí" por transferencia va al flujo de tarjeta (los dos llaman a /checkout): el de transferencia solo recibe fotos.
    assert.equal(decideRoute({ ...confirmCard, paymentMethod: "transfer" }, { message: "dale" }, on).route, "checkoutCard");
    assert.equal(decideRoute({ ...confirmCard, paymentMethod: "transfer" }, { message: "si" }, { bank: false, cardEnabled: true }).route, "conversation");
    assert.equal(decideRoute(confirmCard, { message: "no, cambia el correo" }, on).route, "conversation");
    const before = JSON.stringify(confirmCard);
    decideRoute(confirmCard, { message: "sí" }, on);
    assert.equal(JSON.stringify(confirmCard), before, "no modifica el estado");
  });

  await test("lo que decide /brain coincide con lo que responde el flujo destino", async () => {
    for (const [method, expected] of [["tarjeta", "checkoutCard"], ["transferencia", "checkoutTransfer"]] as const) {
      const fake = fakeDeps();
      const results = await conversation(fake, ["monitor", "1", "Eva Ruiz", "eva@mail.com", "Quito", method]);
      const state = results.at(-1)!.state;
      assert.equal(decideRoute(state, { message: "si" }, { bank: true, cardEnabled: true }).route, "checkoutCard");
      const turn = await handleTurn(state, { message: "si" }, fake.deps);
      assert.equal(turn.route, expected);
      assert.equal(turn.intent, "orden_creada");
    }
  });

  await test("reglas del equipo (Selena 17-oct): sin servicio ni repuestos para Mac, aunque la respuesta sea fija", async () => {
    const persona = { personality: "amable al decir que no contamos con algo", alwaysSay: ["cuando pregunten por servicio técnico de Mac o repuestos indicarle que no brindamos ese servicio para esta marca"], neverSay: [] };
    const draft = "Sí! Te cotizamos repuestos para tu Mac 🔧 Qué pieza necesitas?";
    const original = gemini.geminiJson;
    try {
      let prompt = "";
      (gemini as any).geminiJson = async (request: any) => {
        prompt = `${request.system}\n${request.text}`;
        return { cumple: false, message: "Uy, qué pena 🙏 Para Mac no brindamos servicio técnico ni repuestos. Si necesitas algo para otra marca o buscas un equipo nuevo, aquí estoy!", terminaFlujo: true };
      };
      const checked = await applyTeamRules(draft, "Tienen respuesta de Mac? Conf", "", persona);
      assert.equal(checked.ok, false);
      assert.equal(checked.endFlow, true);
      assert.match(checked.message, /Para Mac no brindamos/);
      assert.match(prompt, /no brindamos ese servicio para esta marca[\s\S]*Tienen respuesta de Mac/, "la IA ve la regla y el mensaje del cliente");
      (gemini as any).geminiJson = async () => ({ cumple: true });
      assert.equal((await applyTeamRules("Hola!", "hola", "", persona)).ok, true);
      (gemini as any).geminiJson = async () => null;
      assert.equal((await applyTeamRules(draft, "x", "", persona)).message, draft, "IA caída: sale la respuesta original");
      let called = false;
      (gemini as any).geminiJson = async () => ((called = true), { cumple: false, message: "otra cosa distinta" });
      await applyTeamRules(draft, "x", "", { personality: "", alwaysSay: [], neverSay: [] });
      assert.equal(called, false, "sin reglas no se llama a la IA");
    } finally {
      (gemini as any).geminiJson = original;
    }
  });

  await test("voz con IA: varía el texto pero conserva los datos exactos", async () => {
    const draft = "Listo, tu pedido *MP-00012* ya está registrado 🎉\n\nTransfiere *$190.00* a esta cuenta 👇\n🏦 *Produbanco*\nN.º *12040641835*\n\nMándame la foto del comprobante 📸";
    const original = gemini.geminiJson;
    try {
      const good = "Ya quedó tu pedido *MP-00012* 🥳\n\nTransfiere *$190.00* a esta cuenta 👇\n🏦 *Produbanco*\nN.º *12040641835*\n\nCuando transfieras, pásame la foto del comprobante 📸💙";
      (gemini as any).geminiJson = async () => ({ message: good });
      assert.equal(await naturalize(draft, []), good);
      // Cambia el número de pedido en el texto libre: se descarta.
      (gemini as any).geminiJson = async () => ({ message: good.replace("MP-00012", "MP-00013") });
      assert.equal(await naturalize(draft, []), draft);
      // Cambia un número de cuenta: se descarta y sale el borrador.
      (gemini as any).geminiJson = async () => ({ message: good.replace("12040641835", "12040641836") });
      assert.equal(await naturalize(draft, []), draft);
      // Inventa un texto larguísimo: se descarta.
      (gemini as any).geminiJson = async () => ({ message: `${good}\n${"bla ".repeat(400)}` });
      assert.equal(await naturalize(draft, []), draft);
      // Mete signos de apertura: se limpian.
      (gemini as any).geminiJson = async () => ({ message: `¡Ya quedó! ${good}` });
      assert.doesNotMatch(await naturalize(draft, []), /[¿¡]/);
      // IA caída: borrador.
      (gemini as any).geminiJson = async () => null;
      assert.equal(await naturalize(draft, []), draft);
    } finally {
      (gemini as any).geminiJson = original;
    }
    assert.equal(keepsData("Y tu correo? 📧", "Me pasas tu correo? 😊"), true, "sin datos, puede cambiar todo");
    assert.equal(keepsData("Escríbeme *retiro* si lo recoges", "Si lo recoges, escribe retiro"), false, "conserva las palabras en negrita");
    assert.equal(keepsData("Soy *Mila* 🤖, tu agente de *Megaprinter* ✨", "Hola! Soy *Mila* de *Megaprinter* 😊"), false, "mantiene la presentación de agente");
    assert.equal(keepsData("Soy *Mila* 🤖, tu agente de *Megaprinter* ✨ Pídeme lo que necesites, te ayudo siempre", "Holi! Soy *Mila* 🤖, tu agente en *Megaprinter* 💙 Pídeme lo que necesites, siempre te ayudo"), true);
  });

  await test("formato de la IA: viñetas con * no rompen las negritas", () => {
    assert.equal(cleanAnswer("*La *Lenovo* por *$870.00*."), "• La *Lenovo* por *$870.00*.");
    assert.equal(cleanAnswer("* Opción *HP*"), "• Opción *HP*");
    assert.equal(cleanAnswer("Te conviene *16 GB* de RAM."), "Te conviene *16 GB* de RAM.");
    assert.equal(cleanAnswer("precio *raro"), "precio raro");
  });

  await test("respuesta de IA con precio inventado se descarta", () => {
    assert.equal(answerPricesAreReal("La HP cuesta *$649.00* y la Dell $899.00", CATALOG), true);
    assert.equal(answerPricesAreReal("La HP cuesta $599.00", CATALOG), false);
    assert.equal(answerPricesAreReal("Sin precios", CATALOG), true);
  });

  await test("helpers de BuilderBot: teléfono, historial y URL del archivo", () => {
    assert.equal(toE164("593991234567:12@s.whatsapp.net"), "+593991234567");
    assert.equal(toE164("0991234567"), "+593991234567");
    assert.equal(toE164("{from}"), "");
    assert.equal(toE164("12345@lid"), "lid:12345");
    assert.ok(phoneVariants("+593991234567").includes("0991234567"));
    assert.equal(latestUserMessage('[{"role":"user","content":"hola"},{"role":"assistant","content":"¿qué buscas?"},{"role":"user","content":"laptop"}]'), "laptop");
    assert.equal(latestUserMessage("user: hola\nassistant: dime\nuser: impresora"), "impresora");
    assert.equal(readMediaUrl({ urlTempFile: "https://tmp.builderbot/x.jpg" }), "https://tmp.builderbot/x.jpg");
    assert.equal(readMediaUrl({ urlTempFile: "{urlTempFile}" }), "");
  });

  await test("detectores: elección, cantidad y forma de pago", () => {
    assert.equal(extractChoice("la 2", 3), 2);
    assert.equal(extractChoice("el primero", 3), 1);
    assert.equal(extractChoice("7", 3), null);
    assert.equal(extractQuantity("core i5 8 gb"), null);
    assert.equal(extractQuantity("2 laptops"), 2);
    assert.equal(detectPaymentMethod("envíenme a Guayaquil"), null);
    assert.equal(detectPaymentMethod("hago un depósito"), "transfer");
    assert.equal(detectPaymentMethod("con tarjeta de crédito"), "card");
  });

  // ─── Regresiones de los chats reales (oct-2026, bitácora de producción) ───

  await test("chats reales: tienda, horarios y seguimiento de casos van con datos reales o a una persona", async () => {
    for (const message of ["Ubicación", "Me ayuda dónde ubican", "Dirección", "Ayúdame con la ubicación"]) {
      const [result] = await conversation(fakeDeps(), [message]);
      assert.equal(result.decision, "R8:tienda", message);
      assert.match(result.reply, /Tungurahua 103[\s\S]*Tungurahua 205/);
      assert.doesNotMatch(result.reply, /Quito/);
    }
    const [hours] = await conversation(fakeDeps(), ["Horario"]);
    assert.match(hours.reply, /Sábado: 9:00 AM/);
    for (const message of [
      "me confirma amiga",
      "Buen dia Me puede dar información sobre mi laptop que dejé en dia sábado Gracias",
      "Buenas tardes. Me. Indica si el técnico dejó mi laptop",
      "Por fa no me han dicho nada y deseo saber si le van a solucionar si no para retirar el equipo",
      "Buenas tardes, alguna novedad?",
      "Código 1112",
    ]) {
      const [result] = await conversation(fakeDeps(), [message]);
      assert.equal(result.route, "human", message);
      assert.equal(result.decision, "R2:seguimiento_caso", message);
      assert.equal(decideRoute(null, { message }, { bank: true, cardEnabled: true }).route, "human", `brain: ${message}`);
    }
    const [price] = await conversation(fakeDeps(), ["me indica el precio de la laptop i7"]);
    assert.notEqual(price.route, "human", "pedir un precio no es seguimiento de un caso");
  });

  await test("chats reales: 'sí' a un asesor ofrecido, 'ok' después del traspaso y saludos repetidos", async () => {
    const offered = { ...createInitialState(), offeredHuman: true };
    const [accepted] = await conversation(fakeDeps(), ["Si es posible"], offered);
    assert.equal(accepted.route, "human");
    assert.equal(decideRoute(offered, { message: "Si" }, { bank: true, cardEnabled: true }).route, "human");
    const ticket = await conversation(fakeDeps(), ["mi impresora no imprime", "Jonathan Lucero", "si", "sí ✅"]);
    assert.equal(ticket[2].decision, "R10:ticket_creado");
    assert.equal(ticket[3].decision, "R2:esperando_asesor", "no vuelve a saludar como si nada");
    const greetings = await conversation(fakeDeps(), ["Buen día", "hola", "Mmm, entiendo. Continúa."]);
    assert.equal(greetings[0].decision, "R9:saludo");
    assert.equal(greetings[1].decision, "R9:saludo_corto");
    assert.equal(greetings[2].decision, "R9:ok");
  });

  await test("chats reales: pago, dudas y elección dentro de la lista", async () => {
    const cash = await conversation(fakeDeps(), ["monitor", "1", "Priscila Pincay", "p@mail.com", "Retiro", "Efectivo en el local"]);
    assert.equal(cash.at(-1)!.decision, "R6:efectivo");
    assert.equal(cash.at(-1)!.route, "human");
    const doubt = await conversation(fakeDeps(), ["monitor", "1", "Maria Pozo López", "m@mail.com", "Primero voy averiguar"]);
    assert.equal(doubt.at(-1)!.decision, "R6:sin_apuro");
    assert.equal(doubt.at(-1)!.state.address, "", "una duda no es una dirección");
    const confirm = await conversation(fakeDeps(), ["monitor", "1", "Melanie P", "m@mail.com", "Manabí", "transferencia", "No me ha llegado la información"]);
    assert.notEqual(confirm.at(-1)!.decision, "R7:pedir_cambio");
    const shown = { ...createInitialState(), stage: "choosing" as const, options: [{ productId: "p3", name: "Impresora Epson L3250 tinta continua WiFi", price: 229 }], lastQuestion: "*1.* Impresora Epson L3250 — *$229.00*\nCuál te agrego?" };
    const [epson] = await conversation(fakeDeps(), ["Epson"], shown);
    assert.equal(epson.state.cart[0]?.productId, "p3", "'Epson' elige la opción mostrada");
    const [option] = await conversation(fakeDeps(), ["Hola buenas noches por ahora me quedo con la opción 1 dígame para cuándo estaría Y a qué cuenta le puedo transferir gracias"]);
    assert.equal(option.route, "human", "opciones que dio un asesor");
    assert.equal(option.state.cart.length, 0);
    const paid = (await conversation(fakeDeps({ cardCheck: { outcome: "paid_now", orderNumber: "MP-00001", total: 420, paymentLink: "" } }), ["ya pagueee"]))[0];
    assert.equal(paid.decision, "R3:pago_confirmado");
    const receipt = await conversation(fakeDeps({ receipt: { status: "no_order" } }), [{ media: "https://x/y.jpg" }]);
    assert.equal(receipt[0].route, "human", "comprobante suelto lo valida una persona");
  });

  await test("chats reales: servicio técnico responde el precio y se puede salir del ticket", async () => {
    const [price] = await conversation(fakeDeps(), ["Buenas noches, la revisión tiene algún precio"]);
    assert.equal(price.decision, "R10:precio_revision");
    assert.match(price.reply, /sin costo/);
    const asked = await conversation(fakeDeps(), ["Hola Megaprinter, necesito agendar un diagnóstico técnico.", "Que precio tiene. La revisión?"]);
    assert.equal(asked[1].decision, "R10:ticket_precio");
    assert.match(asked[1].reply, /sin costo[\s\S]*equipo/);
    const loop = await conversation(fakeDeps(), ["No imprime todos los colores al momento de impresión", "1", "Maria Pozo", "Deseo saber precio de impresora Epson L3250"]);
    assert.equal(loop[2].step, "ticket_confirm");
    assert.notEqual(loop[3].decision, "R10:ticket_mas_detalle", "un precio de producto no se pega al problema");
    assert.equal(loop[3].state.ticket.type, "");
    const out = await conversation(fakeDeps(), ["mi impresora no imprime", "Cambio de tema"]);
    assert.equal(out.at(-1)!.decision, "R10:ticket_cancelado");
    const parts = await conversation(fakeDeps(), ["Y el cabezal de color para esta impresora"]);
    assert.equal(parts[0].decision, "R10:suministros", "repuestos se cotizan, no 'no vendemos'");
  });

  await test("chats reales oct-08: cuenta del banco, asesor, resma, problemas de impresión, visita y menú suelto", async () => {
    const one = async (message: string) => (await conversation(fakeDeps({ banks: FOUR_BANKS }), [message]))[0];
    const pichincha = await one("Cuenta Pichincha");
    assert.equal(pichincha.decision, "R3:datos_cuenta");
    assert.match(pichincha.reply, /Banco Pichincha[\s\S]*2203005219/);
    assert.doesNotMatch(pichincha.reply, /Banco Guayaquil/);
    assert.match((await one("me pasas el numero de cuenta")).reply, /Banco Guayaquil[\s\S]*Banco Pichincha/);
    assert.notEqual((await one("Quito, Pichincha")).decision, "R3:datos_cuenta", "provincia, no banco");
    for (const message of ["puedo hablar no con un bot jeje", "Me puede atender"]) assert.equal((await one(message)).route, "human", message);
    assert.equal((await one("a que hora atienden")).decision, "R8:tienda");
    assert.equal((await one("Me puede enviar una resma")).decision, "R10:suministros");
    assert.equal((await one("Hace 3 meses compramos una impresora XP 5200 pero hace 2 semanas ha tenido problemas para imprimir los colores y salen distorsionados")).decision, "R10:servicio_tecnico");
    assert.equal((await one("Ya sería para ir en 1 hora a realizar la comprar")).decision, "R2:coordinar_visita");
    assert.equal((await one("Envié dirección")).decision, "R2:coordinar_visita");
    const bare = await conversation(fakeDeps(), ["hola", "4", "9"]);
    assert.equal(bare[2].decision, "R2:menu_asesor", "un número suelto es del menú");
    assert.equal(cleanAnswer("Qué chévere, Melanie! Te confirmo que todos nuestros precios ya incluyen IVA."), "Te confirmo que todos nuestros precios ya incluyen IVA.");
  });

  await test("IA con historial: 'A4' completa la resma, asesor, cuenta y nombre que no es nombre", async () => {
    const ai = (intent: string, searchQuery = "") => ({ intent, items: [], remove: [], searchQuery, suggestions: [], source: "ai" }) as any;
    const fake = fakeDeps({ banks: FOUR_BANKS });
    fake.deps.extract = async (message) =>
      message === "A4" ? ai("suministros", "resma de papel A4") : message === "quiero que alguien me ayude" ? ai("humano") : message === "donde les pago" ? ai("cuenta_bancaria") : heuristicExtract(message, {} as any);
    const a4 = await conversation(fake, ["A4", "Está misma", "Laura Pin", "sí"]);
    assert.equal(a4[0].decision, "R10:suministros_ia");
    assert.equal(a4[1].decision, "R10:ticket_nombre_invalido", "'Está misma' no es un nombre");
    assert.match(a4[2].reply, /resma de papel A4/);
    assert.equal(fake.tickets[0].type, "suministros");
    assert.equal((await conversation(fake, ["quiero que alguien me ayude"]))[0].route, "human");
    assert.equal((await conversation(fake, ["donde les pago"]))[0].decision, "R3:datos_cuenta");
  });

  await test("Ramiro Cevallos (16-oct): cambio de pantalla de una Dell ofrece taller o cotización de repuesto", async () => {
    assert.equal(partRequest("Cambio de pantalla de una Dell"), "pantalla");
    assert.equal(partRequest("Una pantalla para una laptop Dell pantalla táctil Slim"), "pantalla");
    assert.equal(partRequest("tengo una hp de 14 pulgadas la pantalla sale verde"), "", "una falla no es pedir la pieza");
    assert.equal(inferDevice("Cambio de pantalla de una Dell"), "laptop");
    assert.equal(inferDevice("mi epson no imprime"), "impresora");

    const quote = fakeDeps();
    const turns = await conversation(quote, ["Cambio de pantalla de una Dell", "2", "Ramiro Cevallos", "sí"]);
    assert.equal(turns[0].step, "ticket_option", "no vuelve a preguntar el equipo");
    assert.match(turns[0].reply, /\*1\.\* 🛠️ Cambio en nuestro taller[\s\S]*\*2\.\* 🧾 Cotización de repuesto/);
    assert.equal(turns[1].decision, "R10:ticket_cotizar_repuesto");
    assert.match(turns[2].reply, /Cotización de repuestos[\s\S]*Pantalla para laptop Dell/);
    assert.equal(turns[3].decision, "R10:ticket_creado");
    assert.match(turns[3].reply, /cotización de repuesto \*ST-00001\*/);
    assert.deepEqual(quote.tickets[0].tags, ["Cotización de repuestos"]);
    assert.equal(quote.tickets[0].type, "suministros");

    const shop = fakeDeps();
    const repair = await conversation(shop, ["Cambio de pantalla de una Dell", "1", "Ramiro Cevallos", "sí"]);
    assert.equal(repair[1].decision, "R10:ticket_cambio_taller");
    assert.equal(shop.tickets[0].type, "servicio_tecnico");
    assert.deepEqual(shop.tickets[0].tags, []);

    const byPrice = await conversation(fakeDeps(), ["Cambio de pantalla de una Dell", "cuanto cuesta la pantalla"]);
    assert.equal(byPrice[1].decision, "R10:ticket_cotizar_repuesto", "preguntar el precio elige cotizar, no sale del ticket");

    const charger = fakeDeps();
    await conversation(charger, ["necesito un cargador para laptop lenovo", "Ana Pérez", "sí"]);
    assert.deepEqual(charger.tickets[0]?.tags, ["Cotización de repuestos"], "repuestos que ya iban a suministros también se etiquetan");
  });

  await test("cotización de repuesto con foto: la lee, la anota y la adjunta al ticket", async () => {
    const fake = fakeDeps({
      receipt: { status: "image", kind: "other", description: "una pantalla de laptop Dell Inspiron 15 3520, P/N 0X1Y2Z", searchQuery: "", productIds: [], exactMatch: false, photoUrl: "https://res.cloudinary.com/x/foto.jpg" },
    });
    const turns = await conversation(fake, ["hola", "7", { media: "https://x.test/f.jpg" }, "Ramiro Cevallos", "sí"]);
    assert.equal(turns[2].decision, "R1:foto_del_ticket");
    assert.match(turns[2].reply, /Veo una pantalla de laptop Dell Inspiron 15 3520, P\/N 0X1Y2Z[\s\S]*cotizar el repuesto exacto/);
    assert.equal(turns[2].step, "ticket_name", "la foto ya cuenta qué repuesto necesita");
    assert.match(turns[3].reply, /Cotización de repuestos[\s\S]*Foto: una pantalla de laptop Dell Inspiron 15 3520/);
    assert.deepEqual(fake.tickets[0].photos, ["https://res.cloudinary.com/x/foto.jpg"]);
    assert.deepEqual(fake.tickets[0].tags, ["Cotización de repuestos"]);
  });

  await test("cotización con la foto del equipo entero: pregunta qué pieza y suma lo que vio", async () => {
    const fake = fakeDeps({
      receipt: { status: "image", kind: "product", description: "una laptop Lenovo IdeaPad Slim 3 gris", searchQuery: "laptop lenovo", productIds: [], exactMatch: false, photoUrl: "https://res.cloudinary.com/x/l.jpg" },
    });
    const turns = await conversation(fake, ["hola", "7", { media: "https://x.test/l.jpg" }, "la pantalla", "Ramiro Cevallos", "sí"]);
    assert.equal(turns[2].decision, "R1:foto_repuesto_sin_pieza");
    assert.match(turns[2].reply, /Qué pieza necesitas de ese equipo/);
    assert.equal(turns[3].decision, "R10:ticket_detalle");
    assert.equal(fake.tickets[0].issue, "la pantalla. Foto: una laptop Lenovo IdeaPad Slim 3 gris");
    assert.deepEqual(fake.tickets[0].photos, ["https://res.cloudinary.com/x/l.jpg"]);
  });

  await test("chat real 17-oct: foto de una laptop en uso + 'Quiero ese producto' muestra las parecidas", async () => {
    const laptopInUse = { status: "image", kind: "other", description: "una laptop gris abierta y encendida sobre un soporte", searchQuery: "laptop", productIds: [], exactMatch: false } as const;
    const [photo] = await conversation(fakeDeps({ receipt: laptopInUse as any }), [{ media: "https://x.test/l.jpg" }]);
    assert.equal(photo.decision, "R1:foto_producto_parecido", "una laptop en uso es un producto aunque la IA diga 'otra cosa'");
    assert.match(photo.reply, /Laptop HP 15/);

    const unclear = { status: "image", kind: "other", description: "un equipo gris sobre una mesa", searchQuery: "", productIds: [], exactMatch: false } as const;
    const fake = fakeDeps({ receipt: unclear as any });
    const turns = await conversation(fake, [{ media: "https://x.test/l.jpg" }, "Quiero ese producto"]);
    assert.equal(turns[0].decision, "R1:imagen");
    assert.match(turns[0].reply, /Veo un equipo gris sobre una mesa/);
    assert.notEqual(turns[1].decision, "R9:eleccion_no_entendida", "no pide un número sin lista");
    assert.equal(turns[1].decision, "R2:foto_sin_stock");

    const later = { status: "image", kind: "other", description: "una impresora epson sobre un escritorio", searchQuery: "", productIds: [], exactMatch: false } as const;
    const [, asked] = await conversation(fakeDeps({ receipt: { ...later, description: "algo borroso" } as any }), [{ media: "https://x.test/p.jpg" }, "cuál hay"]);
    assert.equal(asked.decision, "R2:foto_sin_stock");

    // Lista de hace 3 horas: ya no traba el chat.
    const stale = { ...createInitialState(), stage: "choosing" as const, options: [{ productId: "p1", name: "Laptop HP 15", price: 649 }], optionsAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString() };
    const [fresh] = await conversation(fakeDeps(), ["impresora epson"], stale);
    assert.notEqual(fresh.decision, "R9:eleccion_no_entendida");
    // Sesion vieja sin fecha cuyo ultimo mensaje no tenia lista (el chat real): tampoco pide un numero.
    const oldSession = { ...createInitialState(), stage: "choosing" as const, options: [{ productId: "p1", name: "Laptop HP 15", price: 649 }], lastQuestion: "Recibí tu imagen 📎 Cuéntame qué necesitas" };
    const [noTrap] = await conversation(fakeDeps(), ["Quiero ese producto"], oldSession);
    assert.notEqual(noTrap.decision, "R9:eleccion_no_entendida");
  });

  await test("chat real 17-oct: 'Tienen respuesta de Mac?' es repuesto y se conversa, sin lista de equipos", async () => {
    assert.equal(asksPartsQuote("Tienen respuesta de Mac? Conf"), true);
    assert.equal(asksPartsQuote("tienen repuestos para lenovo"), true);
    assert.equal(asksPartsQuote("no me llega respuesta del asesor"), false);
    const fake = fakeDeps();
    const turns = await conversation(fake, ["Tienen respuesta de Mac? Conf", "la pantalla de un MacBook Air 2020", "Diego Reyes", "sí"]);
    assert.equal(turns[0].decision, "R10:repuestos_conversado");
    assert.match(turns[0].reply, /^Sí! Te cotizamos repuestos para tu Mac 🔧 Qué pieza necesitas\?/);
    assert.doesNotMatch(turns[0].reply, /Impresora|Cámaras/, "sin la lista de equipos");
    assert.match(turns[2].reply, /Cotización de repuestos[\s\S]*la pantalla de un MacBook Air 2020\. Repuesto para Mac/);
    assert.deepEqual(fake.tickets[0].tags, ["Cotización de repuestos"]);
    const direct = await conversation(fakeDeps(), ["tienen repuestos de pantalla para Dell"]);
    assert.equal(direct[0].step, "ticket_name", "si ya dijo la pieza, pasa al nombre");
    assert.equal(cleanAnswer("Los tres modelos están disponibles para entrega inmediata. Te muestro las opciones 😊"), "Te muestro las opciones 😊");
  });

  await test("garantía Canon (17-oct): manda el formulario oficial y avisa en el panel", async () => {
    const url = "https://encuestaclacanon.com/encuesta-canon-latin-america-group-bolivia-y-ecuador/pixma-serie-g-bolivia-y-ecuador/encuesta-pixma-serie-g-bolivia-y-ecuador/";
    for (const text of ["garantia canon", "Hola, cómo registro la garantía de mi impresora Canon G3110?", "garantía de mi pixma", "quiero registrar mi impresora canon"]) {
      const [turn] = await conversation(fakeDeps(), [text]);
      assert.equal(turn.decision, "R11:garantia_canon", text);
      assert.ok(turn.reply.includes(url), "el link va completo");
      assert.equal(turn.alert?.type, "warranty_canon");
      assert.equal(decideRoute(createInitialState(), { message: text }, { bank: true, cardEnabled: true }).route, "conversation", "no salta al asesor");
    }
    const [other] = await conversation(fakeDeps(), ["garantía de mi laptop hp"]);
    assert.notEqual(other.decision, "R11:garantia_canon", "otra marca sigue su camino");
  });

  await test("personalidad: lo que pide el equipo entra al prompt y las frases prohibidas se detectan", async () => {
    assert.equal(personaForPrompt({ personality: "", alwaysSay: [], neverSay: [] }), "");
    const block = personaForPrompt({ personality: "Seria pero cálida", alwaysSay: ["Ofrece el retiro en tienda"], neverSay: ['Nunca digas "mi amor"'] });
    assert.match(block, /Seria pero cálida[\s\S]*Siempre:\n- Ofrece el retiro[\s\S]*Nunca digas ni hagas:\n- Nunca digas "mi amor"/);
    assert.deepEqual(bannedPhrases({ personality: "", alwaysSay: [], neverSay: ['Nunca digas "mi amor" ni “corazón”', "no tutees"] }), ["mi amor", "corazón"]);
  });

  await test("vista: la foto de producto guarda el id y la lista lo recuerda para aprender", async () => {
    const fake = fakeDeps({ receipt: { status: "image", kind: "product", description: "una laptop HP", searchQuery: "laptop hp", productIds: ["p1"], exactMatch: true, photoMatchId: "foto1" } });
    const [turn] = await conversation(fake, [{ media: "https://x.test/f.jpg" }]);
    assert.equal(turn.decision, "R1:foto_producto_exacto");
    assert.equal(turn.state.photoMatchId, "foto1");
  });

  await test("fotos: la lista manda la foto de cada producto que la tiene cargada", async () => {
    const laptops = (await conversation(fakeDeps(), ["hola", "2"]))[1];
    assert.equal(laptops.images?.length, 1, "solo la HP tiene foto");
    assert.match(laptops.images![0].caption, /^\*1\.\* Laptop HP 15/);
    const message = withImages(laptops.reply, laptops.images);
    assert.match(message, /^\*1\.\* Laptop HP 15[^\n]*\nhttps:\/\/res\.cloudinary\.com\/demo\/image\/upload\/hp15\.jpg\n\n/);
    assert.ok(message.endsWith(laptops.reply), "el texto con la pregunta va al final");
    assert.equal(withImages("hola", []), "hola");
    assert.equal(
      whatsappImageUrl("https://res.cloudinary.com/uvbyfyme/image/upload/f_auto,q_auto/v1/megaprinter/catalog/epson-l1250"),
      "https://res.cloudinary.com/uvbyfyme/image/upload/q_auto/v1/megaprinter/catalog/epson-l1250.jpg",
      "Cloudinary sin extension se pide en .jpg",
    );
    assert.equal(whatsappImageUrl("https://res.cloudinary.com/x/image/upload/v1/a/b.jpg"), "https://res.cloudinary.com/x/image/upload/v1/a/b.jpg");
  });

  await test("impresoras (9-dic-2026): todo el catálogo en fotos y 'más' manda el Drive", async () => {
    const catalog: BotProduct[] = [
      ...CATALOG,
      { id: "p5", name: "Impresora Canon G3170 tinta continua", price: 199, originalPrice: null, category: "Impresoras", kind: "product", description: "", specs: "", imageUrl: "https://res.cloudinary.com/demo/image/upload/g3170.jpg" },
      { id: "p6", name: "Impresora HP Smart Tank 580", price: 259, originalPrice: null, category: "Impresoras", kind: "product", description: "", specs: "", imageUrl: "https://res.cloudinary.com/demo/image/upload/580.jpg" },
    ];
    const deps = () => {
      const fake = fakeDeps();
      fake.deps.loadCatalog = async () => catalog;
      return fake;
    };
    const turns = await conversation(deps(), ["hola", "1", "tienes más modelos?"]);
    assert.equal(turns[1].decision, "R8:catalogo_impresoras");
    assert.equal(turns[1].state.options.length, 3, "todas las impresoras");
    assert.equal(turns[1].images?.length, 2, "cada impresora con foto va como imagen");
    assert.match(turns[1].reply, /Escríbeme \*más\*/);
    assert.equal(turns[2].decision, "R8:catalogo_impresoras_drive");
    assert.match(turns[2].reply, /drive\.google\.com\/drive\/folders\/19o_kpJfPnvBg3NSa1CPcGNrHTZ9fHYXe/);
    const asked = await conversation(deps(), ["tienen la impresora epson l3250?"]);
    assert.equal(asked[0].decision, "R8:catalogo_impresoras", "preguntar por una impresora muestra todas");
    assert.equal(asked[0].state.options[0].productId, "p3", "la que pidió va primero");
    // Chat real 9-dic-2026: el saludo se comía el pedido y salía el menú.
    for (const greeting of ["Holaaa tienen impresoras epson", "hola buenas tardes, tienen impresoras?", "Buenos días quiero una impresora"]) {
      const [turn] = await conversation(deps(), [greeting]);
      assert.equal(turn.decision, "R8:catalogo_impresoras", greeting);
    }
    const hiLaptop = await conversation(deps(), ["hola tienen laptops dell?"]);
    assert.notEqual(hiLaptop[0].decision, "R9:saludo", "el saludo con un pedido no manda el menú");
    const justHi = await conversation(deps(), ["Holaaa buenas tardes"]);
    assert.match(justHi[0].reply, /\*1\.\* 🖨️ Impresoras/, "un saludo solo sí muestra el menú");
    const laptops = await conversation(deps(), ["hola", "2", "tienes más?"]);
    assert.notEqual(laptops[2].decision, "R8:catalogo_impresoras_drive", "el Drive es solo de impresoras");
    const quantity = await conversation(deps(), ["hola", "1", "1", "quiero 2 más"]);
    assert.notEqual(quantity[3].decision, "R8:catalogo_impresoras_drive", "'2 más' es cantidad, no el Drive");
  });

  await test("menú numerado: el saludo muestra opciones y cada número lleva a su lugar", async () => {
    const [hello] = await conversation(fakeDeps(), ["hola"]);
    assert.match(hello.reply, /\*1\.\* 🖨️ Impresoras[\s\S]*\*5\.\* 🛠️ Servicio técnico[\s\S]*\*7\.\* 🔧 Cotización de repuestos[\s\S]*\*9\.\* 🙋 Hablar con un asesor/);
    assert.equal(hello.state.menuShown, true);
    const printers = await conversation(fakeDeps(), ["hola", "1", "1"]);
    assert.equal(printers[1].decision, "R8:catalogo_impresoras");
    assert.equal(printers[2].state.cart[0].productId, "p3", "luego el número elige el producto");
    const laptops = (await conversation(fakeDeps(), ["hola", "2"]))[1];
    assert.match(laptops.reply, /HP 15[\s\S]*Dell/);
    const service = (await conversation(fakeDeps(), ["hola", "5"]))[1];
    assert.equal(service.step, "ticket_device");
    const human = (await conversation(fakeDeps(), ["hola", "9"]))[1];
    assert.equal(human.route, "human");
    assert.equal(human.notifyTeam, true, "avisa al equipo");
    assert.equal(decideRoute(hello.state, { message: "9" }, { bank: true, cardEnabled: true }).route, "human");
    assert.equal(decideRoute(hello.state, { message: "8" }, { bank: true, cardEnabled: true }).route, "catalog");
    assert.equal(decideRoute(hello.state, { message: "7" }, { bank: true, cardEnabled: true }).route, "conversation");
    const parts = fakeDeps();
    const quote = await conversation(parts, ["hola", "7", "pantalla para laptop Dell Inspiron 15", "Ramiro Cevallos", "sí"]);
    assert.equal(quote[1].decision, "R10:menu_repuestos");
    assert.match(quote[1].reply, /Qué repuesto necesitas/);
    assert.match(quote[3].reply, /Cotización de repuestos[\s\S]*pantalla para laptop Dell Inspiron 15/);
    assert.equal(quote[4].decision, "R10:ticket_creado");
    assert.deepEqual(parts.tickets[0].tags, ["Cotización de repuestos"], "la opción 7 etiqueta el ticket");
    const again = await conversation(fakeDeps(), ["asesor", "asesor"]);
    assert.equal(again[1].decision, "R2:esperando_asesor", "en traspaso no repite el aviso");
    assert.ok(!again[1].notifyTeam, "no repite el correo en 30 min");
    const [menu] = await conversation(fakeDeps(), ["menú"]);
    assert.equal(menu.decision, "R9:menu");
  });

  await test("chats reales oct-08/09: saludos raros, seguimientos, nombre con empresa, catálogo por categoría", async () => {
    const decision = async (...messages: string[]) => (await conversation(fakeDeps(), messages)).at(-1)!.decision;
    for (const hello of ["estimada buenas tardes", "Ola buenas tarde", "Bendiciones", "👋👋👋👋", "hola amiga como esta..."]) {
      assert.match(await decision(hello), /^R9:saludo/, hello);
    }
    for (const followUp of [
      "Hola muy buenas tardes q novedad me tiene",
      "El día lunes compré una impresora canon",
      "Buenas tardes, no me dan respuesta sobre mi maquina apenas puedan ayúdenme con la maquina la necesito para mi trabajo gracias.",
      "La semana antepasada lleve mi impresora a un arreglo porque no agarraba el papel",
    ]) {
      assert.equal(await decision(followUp), "R2:seguimiento_caso", followUp);
    }
    // Nombre con la empresa: se toma el nombre; sin nombre dos veces pasa a una persona.
    const named = await conversation(fakeDeps(), ["necesitamos el toner magenta para la Xerox 6515", "le escribe Juan Carlos Pérez de Tecnycomp"]);
    assert.equal(named[1].state.customerName, "Juan Carlos Pérez");
    // Sin nombre dos veces: se registra igual (antes pasaba a una persona sin solicitud).
    const noNameFake = fakeDeps();
    const noName = await conversation(noNameFake, ["necesitamos el toner magenta para la Xerox 6515", "RUC 0992513837001", "otra cosa", "sí"]);
    assert.equal(noName[2].step, "ticket_confirm");
    assert.equal(noName[3].decision, "R10:ticket_creado");
    assert.equal(noNameFake.tickets[0].customerName, "Cliente de WhatsApp");
    // Proveedor en ingles: no se le pide el nombre en bucle.
    assert.equal((await conversation(fakeDeps(), ["Good day boss! My name is Tonny from Shanghai which is a manufacturer of compatible toner, would you like more details?"]))[0].route, "human");
    // "catálogo de laptop" muestra las laptops, no el resumen de la tienda.
    const laptops = (await conversation(fakeDeps(), ["Hola, me puede ayudar con el catálogo de Laptop"]))[0];
    assert.equal(laptops.decision, "R8:catalogo_laptops");
    assert.match(laptops.reply, /Dell Inspiron/);
    // Elige y luego "Ver el catálogo completo" de la misma lista al pedir el nombre.
    const after = await conversation(fakeDeps(), ["laptop i7", "1", "2"]);
    assert.equal(after[2].decision, "R5:catalogo_tras_elegir");
    assert.equal(after[2].state.cart.length, 1);
    // Kit / caja de mantenimiento es una pieza (suministros), no la revisión.
    assert.equal(await decision("Kit de mantenimiento de la Epson l3260 tiene"), "R10:suministros");
    assert.equal(await decision("Hola el costo de la caja de mantenimiento."), "R10:suministros");
    // Pregunta en vez del problema: no se registra como problema.
    assert.equal(await decision("hola", "5", "Leonardo Rodríguez", "1", "y eso cuanto demora?"), "R10:ticket_pregunta");
    // "me pasas el numero de cuenta" sigue dando las cuentas.
    assert.equal(await decision("me pasas el numero de cuenta"), "R3:datos_cuenta");
  });

  await test("chats reales oct-15: servicio técnico sin muro del nombre, 'No prende' es el problema, anuncio", async () => {
    const fake = fakeDeps();
    const ad = await conversation(fake, ["vi su anuncio y me interesa el servicio técnico. ¿Me pueden dar más info?", "2", "No prende", "Buen día Wilmer Barco.", "sí"]);
    assert.match(ad[0].reply, /diagnóstico es sin costo[\s\S]*Con qué equipo/);
    assert.equal(ad[0].state.ticket.issue, "", "'vi su anuncio' no es el problema");
    assert.equal(ad[2].decision, "R10:ticket_detalle", "'No prende' no cancela");
    assert.equal(ad[3].state.customerName, "Wilmer Barco");
    assert.equal(ad[4].decision, "R10:ticket_creado");
    assert.equal(fake.tickets[0].issue, "No prende");
    const voy = await conversation(fakeDeps(), ["mi laptop no prende", "Voy en camino"]);
    assert.notEqual(voy[1].state.customerName, "Voy en camino");
    const named = await conversation(fakeDeps(), ["mi laptop no prende", "Q tal buen día soy Eduardo Arámbulo"]);
    assert.equal(named[1].state.customerName, "Eduardo Arámbulo");
    const device = await conversation(fakeDeps(), ["necesito servicio técnico", "Para fin de semana"]);
    assert.equal(device[1].step, "ticket_device", "vuelve a preguntar el equipo");
    const store = await conversation(fakeDeps(), ["mi impresora no imprime", "Dirección del negocio"]);
    assert.equal(store[1].decision, "R8:tienda");
  });

  await test("servicio técnico solo para impresoras, laptops y PC (9-dic-2026)", async () => {
    for (const [message, label] of [
      ["necesito servicio técnico para mi monitor", "monitores"],
      ["reparan refrigeradoras? la mía no enfría", "línea blanca"],
      ["tienen servicio técnico de lavadoras", "línea blanca"],
      ["mi televisor no prende, lo reparan?", "televisores"],
      ["necesito mantenimiento de mis cámaras de seguridad", "cámaras de seguridad"],
    ]) {
      const [turn] = await conversation(fakeDeps(), [message]);
      assert.equal(turn.decision, "R10:servicio_no_ofrecido", message);
      assert.match(turn.reply, new RegExp(`No hacemos servicio técnico de ${label}[\\s\\S]*impresoras, laptops y PC`), message);
    }
    const menu = await conversation(fakeDeps(), ["necesito servicio técnico", "es un monitor"]);
    assert.doesNotMatch(menu[0].reply, /Monitor|Cámaras/, "el menú solo lista impresora, laptop y PC");
    assert.match(menu[0].reply, /\*3\.\* .*PC/);
    assert.equal(menu[1].decision, "R10:servicio_no_ofrecido");
    assert.equal(menu[1].state.stage, "idle", "no queda atrapado en el ticket");
    const laptop = await conversation(fakeDeps(), ["mi laptop no prende y el monitor externo tampoco da imagen"]);
    assert.notEqual(laptop[0].decision, "R10:servicio_no_ofrecido", "si habla de una laptop se atiende");
  });

  await test("laptop: al registrar pide la foto de la etiqueta y dice dónde está (9-dic-2026)", async () => {
    const laptop = await conversation(fakeDeps(), ["mi laptop no prende", "Carlos Pérez", "sí"]);
    const done = laptop.at(-1)!;
    assert.equal(done.decision, "R10:ticket_creado");
    assert.match(done.reply, /foto de la etiqueta de tu laptop[\s\S]*parte de abajo[\s\S]*modelo/);
    const printer = await conversation(fakeDeps(), ["mi impresora no imprime", "Carlos Pérez", "sí"]);
    assert.doesNotMatch(printer.at(-1)!.reply, /etiqueta/, "a una impresora no se le pide la etiqueta");
  });

  await test("chats reales oct-15: seguimientos, visitas, relleno y dirección", async () => {
    const decision = async (...messages: string[]) => (await conversation(fakeDeps(), messages)).at(-1)!.decision;
    for (const followUp of [
      "Tengo pendiente q retirar una computadora",
      "Quiero saber en k estado está mi laptop",
      "Buenas Tardes Soy el chico que llevo la laptop Me gustaría saber si ya tienen el diagnóstico, cuanto es y cuando estaría lista.",
      "Buenos días me podría informar si ya se pudo arreglar lo de mi laptop espero una respuesta",
      "Bendiciones! José Campos le saluda referente a la transferencia realizada por la compra de la impresora canon.",
    ]) {
      assert.equal(await decision(followUp), "R2:seguimiento_caso", followUp);
    }
    for (const visit of ["Llegando", "En la esquina", "Ya mismo paso por ahí", "Ya m acerco al local gracias", "Voy en camino"]) {
      assert.equal(await decision(visit), "R2:coordinar_visita", visit);
      assert.equal(decideRoute(null, { message: visit }, { bank: true, cardEnabled: true }).route, "human", `/brain: ${visit}`);
    }
    for (const ack of ["👍", "🫡🫡🫡", "Esta bien", "Ya está bien"]) assert.equal(await decision(ack), "R9:ok", ack);
    for (const address of ["me pasa la dirección", "Buenas noches. Dirección", "Direcion"]) assert.equal(await decision(address), "R8:tienda", address);
    assert.match(await decision("Buena tardes"), /^R9:saludo/);
    assert.equal(await decision("Vengo de TikTok"), "R9:saludo_anuncio");
    const name = (await conversation(fakeDeps(), ["Soy jaime giler"]))[0];
    assert.equal(name.decision, "R9:nombre");
    assert.equal(name.state.customerName, "jaime giler");
  });

  await test("chats reales oct-15: persona, traspaso en silencio y lista que ya no aplica", async () => {
    const decision = async (...messages: string[]) => (await conversation(fakeDeps(), messages)).at(-1)!;
    assert.equal((await decision("Eres IA podría por favor atenderme una persona?")).route, "human");
    assert.equal((await decision("hablo con una persona o con un robot?")).decision, "R2:soy_un_bot");
    assert.equal((await decision("laptop i7", "Un acesor")).route, "human");
    // "te paso con alguien? Respóndeme sí" termina con el menú: el "Si" igual acepta (3 chats reales).
    const vague = fakeDeps();
    vague.deps.extract = async () => ({ intent: "otro", items: [], remove: [], searchQuery: "", suggestions: [], source: "ai" }) as any;
    const offered = await conversation(vague, ["mi primo me dijo que ustedes saben de esas cosas que pasan", "Si"]);
    assert.equal(offered[0].decision, "R9:no_entendido_ofrece_asesor");
    assert.equal(offered[1].route, "human");
    // Pasó a una persona: lo que le dice a la asesora no abre tickets ni busca productos.
    const handoff = await conversation(fakeDeps(), ["asesor", "Buen día srta. Domenica Hoy para llevar mi equipo para el cambio de pantalla", "Podrías ayudarme pasando la cotización por favor", "menú", "2"]);
    assert.equal(handoff[1].decision, "R2:esperando_asesor");
    assert.equal(handoff[1].route, "human");
    assert.equal(handoff[1].state.ticket.type, "", "no abre ticket");
    assert.equal(handoff[2].decision, "R2:esperando_asesor");
    assert.equal(decideRoute(handoff[1].state, { message: "Srta. Si acepta transferencia" }, { bank: true, cardEnabled: true }).route, "human", "/brain lo manda al flujo que silencia");
    assert.equal(handoff[3].decision, "R9:menu", "menú vuelve al bot");
    assert.equal(handoff[4].decision, "R5:menu_laptops");
    // Con una lista a la vista, un pedido nuevo largo no responde "elige el número".
    const inks = await decision("impresora", "Hola buenas tardes el precio del juego de tintas para la Epson");
    assert.notEqual(inks.decision, "R9:eleccion_no_entendida");
    // Foto de su equipo en medio del ticket: no se ofrece comprar.
    const photoFake = fakeDeps({ receipt: { status: "image", kind: "product", description: "una laptop HP con la pantalla dañada", productIds: ["p1"], exactMatch: false, searchQuery: "laptop hp" } as any });
    const photo = await conversation(photoFake, ["mi laptop tiene la pantalla rota", { media: "https://x/foto.jpg" }]);
    assert.equal(photo[1].decision, "R1:foto_del_ticket");
    assert.equal(photo[1].state.cart.length, 0);
  });

  await test("ubicación (audio de Johnny 15-oct): siempre manda direcciones con link de Google Maps; catálogo con link", async () => {
    for (const ask of ["Direcsion", "Me.ayuda con la dirección", "Local fisicobtienen", "Tienen local físico aquí en Guayaquil", "Ayudame con la ubicación", "Paseme la ubicación para llevar la pc", "Buenas noches la dirección", "como llego"]) {
      const [result] = await conversation(fakeDeps(), [ask]);
      assert.equal(result.decision, "R8:tienda", ask);
      assert.match(result.reply, /Tungurahua 103, entre Luis Vernaza[\s\S]*maps\.app\.goo\.gl\/whLgVu9tGFrCfpd37[\s\S]*Tungurahua 205[\s\S]*maps\.app\.goo\.gl\/RTPBZoKzijt7rzub9[\s\S]*Domingo: 10:00 AM/, ask);
    }
    const midTicket = await conversation(fakeDeps(), ["mi laptop no prende", "Dirección del local"]);
    assert.equal(midTicket[1].decision, "R8:tienda");
    assert.match(midTicket[1].reply, /maps\.app\.goo\.gl[\s\S]*nombre/, "da la dirección y sigue con el ticket");
    const [catalog] = await conversation(fakeDeps(), ["hola", "8"]).then((r) => r.slice(1));
    assert.match(catalog.reply, /Catálogo completo[\s\S]*\/products/);
  });

  await test("audios de Johnny 15-oct: sin precios de reparación y lo que no está en catálogo va a un asesor", async () => {
    const price = (await conversation(fakeDeps(), ["cuanto cuesta la revisión de mi laptop"]))[0];
    // 9-dic-2026: la revisión de laptop y PC cuesta $10; la reparación sigue sin precio.
    assert.match(price.reply, /revisión tiene un costo de \*\$10\*/);
    assert.doesNotMatch(price.reply.replace("$10", ""), /\$/, "sin valores de reparación");
    const printer = (await conversation(fakeDeps(), ["cuanto cuesta la revisión de mi impresora"]))[0];
    assert.match(printer.reply, /sin costo/);
    const cpu = (await conversation(fakeDeps(), ["tienen servicio técnico para cpu?"]))[0];
    assert.match(cpu.reply, /(Buenos días|Buenas tardes|Buenas noches) 😊 Sí, sí tenemos servicio técnico[\s\S]*\$10[\s\S]*asesor se comunicará contigo/);
    const fake = fakeDeps();
    fake.deps.extract = async (message) => ({ ...(await heuristicExtract(message, {} as any)), intent: "fuera_de_tema" });
    const keyboard = (await conversation(fake, ["Ando buscado un teclado ergonómico"]))[0];
    assert.equal(keyboard.decision, "R2:no_esta_en_catalogo");
    assert.equal(keyboard.route, "human");
    assert.match(keyboard.reply, /comunicándote con un asesor/);
    assert.equal((await conversation(fake, ["No tiene eso"]))[0].route, "human");
    assert.equal((await conversation(fake, ["hazme la tarea de historia"]))[0].decision, "R8:fuera_de_tema", "lo que no es del negocio sigue redirigido");
    assert.equal((await conversation(fakeDeps(), ["No tiene eso"]))[0].decision, "R2:no_esta_en_catalogo");
    const missing = (await conversation(fakeDeps(), ["quiero un proyector epson"]))[0];
    assert.equal(missing.decision, "R2:no_esta_en_catalogo");
  });

  await test("revisión diaria oct-14: una marca en el paso del nombre no es un nombre", async () => {
    const turns = await conversation(fakeDeps(), ["mi laptop no prende", "una hp"]);
    assert.equal(turns[1].decision, "R10:ticket_nombre_invalido");
    assert.doesNotMatch(turns[1].reply, /👤 Una Hp/i);
  });

  await test("aprendizaje diario: qué lecciones se activan solas, cuáles esperan y cuáles se descartan", async () => {
    const frase = reviewLesson({ tipo: "frase", leccion: "Cuando escriben 'la de tanque' se refieren a impresoras de tinta continua.", ejemplo: "tiene la de tanque?" }, []);
    assert.equal(frase?.status, "activa");
    assert.equal(reviewLesson({ tipo: "evitar", leccion: "Si el cliente manda solo 'ok' tras la ubicación, no le repitas el menú." }, [])?.status, "activa");
    assert.equal(reviewLesson({ tipo: "respuesta", leccion: "Si preguntan si hacen envíos a Quito, di que sí y que el costo lo confirma el equipo." }, [])?.status, "pendiente", "las respuestas las aprueba el equipo");
    assert.equal(reviewLesson({ tipo: "evitar", leccion: "Cuando preguntan por la garantía, explica que es de 12 meses en laptops." }, [])?.status, "pendiente", "con números espera aprobación");
    assert.equal(reviewLesson({ tipo: "frase", leccion: "Algo del negocio que la IA no está segura de afirmar", confirmar: true }, [])?.status, "pendiente");
    assert.equal(reviewLesson({ tipo: "respuesta", leccion: "Si preguntan cuánto cuesta la reparación de pantalla, di que vale $45." }, []), null, "nunca precios de reparación");
    assert.ok(reviewLesson({ tipo: "evitar", leccion: "Nunca des el precio de una reparación aunque el cliente insista; ofrece la revisión." }, []), "prohibirlo sí se puede");
    assert.equal(reviewLesson({ tipo: "frase", leccion: "Qué chévere, cuando dicen 'pana' es amigo." }, []), null);
    assert.equal(reviewLesson({ tipo: "otra", leccion: "Algo con un tipo que no existe en la lista" }, []), null);
    assert.equal(reviewLesson({ tipo: "frase", leccion: "Cuando escriben 'la de tanque' hablan de impresoras de tinta continua." }, [frase!.lesson.text]), null, "no repite lecciones");
    const prompt = lessonsForPrompt([frase!.lesson]);
    assert.match(prompt, /APRENDIZAJES[\s\S]*la de tanque[\s\S]*tiene la de tanque/);
    assert.equal(lessonsForPrompt([]), "");
    const at = new Date("2026-10-14T15:00:00Z");
    const text = transcriptsForPrompt([
      { phone: "+593999999999", problems: 3, events: [{ message: "tiene la de tanque?", reply: "No encontré eso", decision: "R8:sin_resultados", route: "", createdAt: at }] },
      { phone: "+593988888888", problems: 0, events: [{ message: "x".repeat(400), reply: "ok", decision: "R9:saludo", route: "", createdAt: at }] },
    ], 200);
    assert.match(text, /Chat 1[\s\S]*Cliente: tiene la de tanque\?[\s\S]*R8:sin_resultados/);
    assert.doesNotMatch(text, /593999999999|Chat 2/, "sin teléfonos y respeta el tope");
    const team = transcriptsForPrompt([
      { phone: "+593977777777", problems: 2, events: [
        { message: "asesor", reply: "Ya te paso con una persona", decision: "R2:humano", route: "human", createdAt: at },
        { team: "cliente", message: "🎤 necesito tinta para una L3250", createdAt: at },
        { team: "asesor", message: "Sí tenemos, la 544 a $12", createdAt: at },
      ] },
    ]);
    assert.match(team, /Cliente \(le responde una persona, Mila en silencio\): 🎤 necesito tinta[\s\S]*Asesor \(persona del equipo\): Sí tenemos/, "lo del equipo y los audios entran al aprendizaje");
    assert.doesNotMatch(team, /Mila \(\?\): Sí tenemos/, "lo del asesor no se confunde con Mila");
  });

  console.log(`\n${passed} ok, ${failed} fallaron`);
  if (failed) process.exit(1);
}

main();
