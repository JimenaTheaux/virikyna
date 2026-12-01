# Diagnóstico: compensación entre cuentas corrientes y sueldos de dueñas y empleadas

Fecha: 2026-12-01 · Alcance: Virikyna Gestión (solo administradores) · **Solo diagnóstico, sin cambios en código, schema ni datos.**

Fuentes: código del repo (rama `lote-oct-2026`), `supabase/schema/schema.sql` y consultas de solo lectura a producción del 2026-12-01.

> **Implementado el 2026-12-01 (sin aplicar en producción):** `docs/76_compensacion_y_sueldos.sql` + pruebas `docs/76b_…` (46 verificaciones, restauración local del backup de ese día) y `docs/06_estructura_de_datos.md` §41. Diferencias con lo propuesto abajo: (1) la compensación no agrega un valor a los enums de forma de pago: es un cobro y un pago **sin medios** con `compensacion_id`; (2) el vínculo se arma **a mano** desde la ficha del cliente ("Crear cuenta de sueldo" para internas, "Vincular con un proveedor" para terceros, con los de mismo CUIT primero); (3) una venta interna que queda cancelada por compensación se finaliza sola, y `clientes_saldo` cuenta una interna finalizada por lo que se le aplicó.

Pedido de Alicia: las dueñas y empleadas sacan mercadería a cuenta corriente y hoy no hay forma de descontarla del sueldo. Necesita:
- **Compensar** el saldo de cuenta corriente (cliente) contra lo que se le debe a esa persona (proveedor), con comprobantes completos o con una parte de ellos.
- Que el sueldo quede registrado **como sueldo**, no como "pago a proveedor".
- Poder **pagar y cobrar desde Caja Gestión**, con una o varias facturas.

---

## Respuesta corta para Alicia

- Cada dueña y empleada tiene su ficha de cliente interno, que ya existe, y además se la da de alta como **proveedora vinculada** a esa ficha.
- Para pagar el sueldo hay una pantalla nueva, **"Liquidar sueldo"**, en la ficha de la persona. Se escribe el monto y el período, y en el mismo paso:
  1. se genera el comprobante **X de servicios**: no es fiscal y no mueve stock;
  2. se compensa lo que deba en cuenta corriente: el sistema propone todas las ventas pendientes y se pueden destildar o tomar parcialmente;
  3. el resto se paga con uno o varios medios (efectivo, transferencia, cheque) y queda como **egreso de categoría Sueldo**.
- Todo es **una sola operación**: no puede quedar a medias, y si se anula, se anula entera.
- La compensación **no mueve plata**: no toca Efectivo, Mercado Pago ni Galicia, ni el Cierre Z.
- Desde **Caja Gestión → Pendiente de pago / Pendiente de cobro** se puede pagar o cobrar con el formulario completo: varias facturas, varios medios y compensación.

---

## 1. Qué hay hoy

| Tema | Situación |
|---|---|
| Clientes internos | Existen (docs/68). Hoy deben: LOPEZ ANA JULIA $106.500, GRION ALICIA $63.000, ALBORNOZ ALEJANDRA $22.200, MALDONADO BELEN $13.000, BARONTINI JOSE $0 |
| Vínculo cliente ↔ proveedor | No existe. `clientes` y `proveedores` no tienen relación entre sí |
| Medio "compensación" | No existe. Medios de pago a proveedor: `forma_pago_egreso` (efectivo, transferencia, cheque, echeq). Medios de cobro: `forma_pago_venta` |
| Comprobante no fiscal sin stock | Ya existe: `facturas_compra.tipo_compra = 'servicios'` + `letra = 'X'` |
| Categoría del egreso al pagar | `registrar_pago_proveedor_v3` inserta siempre `categoria = 'pago_proveedor'` (schema.sql ~L5199). El enum `categoria_egreso` ya tiene `'sueldo'` |
| Movimientos de cuenta del pago | `movimientos_cuenta.tipo = 'pago_proveedor'`. El enum no tiene `sueldo` |
| Cobro de cuenta corriente | `CobrarClienteModal` ya cobra una o varias ventas (`ventaIds`) con varios medios, desde la ficha del cliente |
| Pagar desde Caja Gestión | Resumen → Pendiente de pago → proveedor → factura: paga **una factura por vez** (`FacturaCompraDetalleModal`) |
| Cobrar desde Caja Gestión | Pendiente de cobro solo lista y **navega a la ficha del cliente**: no cobra desde ahí |

Otro caso de compensación real, fuera de los sueldos: **KOGAN NATALIA (DABLES)** es proveedora y clienta a la vez (debe $17.500 como clienta).

---

## 2. Propuesta

### 2.1 Vínculo cliente ↔ proveedor
- Columna `proveedores.cliente_id` (única, opcional). Para un cliente interno, el vínculo se arma desde su ficha ("Habilitar como proveedora"): crea el proveedor con los mismos datos.
- Un proveedor vinculado a un cliente `interno` es un **proveedor interno**. De eso sale la categoría Sueldo (ver 2.3).
- También sirve para terceros como KOGAN: ahí se compensa, pero el pago sigue siendo "pago a proveedor".

### 2.2 Compensación
- Tabla `compensaciones` (id, cliente_id, proveedor_id, monto, fecha, nota, usuario_id, revertida_at/por) con sus aplicaciones: qué ventas del cliente y qué facturas del proveedor cancela, y por cuánto. Se reutilizan `pagos_cliente_aplicaciones` / `pagos_proveedor_aplicaciones`, colgadas de un pago y un cobro con medio `compensacion`.
- Se puede compensar el comprobante completo o una parte. El monto es el mismo de los dos lados y no puede superar el saldo de lo elegido en ninguno de los dos.
- **Sin `movimientos_cuenta`, sin `egresos`, sin impacto en cierres.**
- En las dos cuentas corrientes aparece una línea "Compensación" con enlace a la otra cuenta. Se revierte como una unidad.
- Valor nuevo `compensacion` en `forma_pago_egreso` y `forma_pago_venta`. Es un `ALTER TYPE … ADD VALUE`: se prueba en una restauración local, no con ROLLBACK.

### 2.3 Sueldo como categoría
- **La categoría la decide el sistema, no la persona que carga:** si el proveedor es interno, el egreso de cada medio se guarda con `categoria = 'sueldo'` y descripción "Sueldo — <nombre> (<período>)". Así no depende de acordarse de elegirla.
- En `movimientos_cuenta`: valor nuevo `sueldo` en el enum de tipo, para que en Caja Gestión → movimientos se lea "Sueldo" y no "Pago a proveedor".
- Reportes de egresos y dashboard: los sueldos pasan a sumar en la categoría Sueldo, igual que los egresos manuales de sueldo que ya existen.
- Los sueldos ya cargados como egreso manual quedan como están. El circuito nuevo arranca con el próximo sueldo.

### 2.4 "Liquidar sueldo" (un solo paso)
RPC nueva `liquidar_sueldo(p_proveedor_id, p_periodo, p_monto, p_venta_ids/montos a compensar, p_medios)`. En una transacción:
1. crea la factura de compra X / servicios / sin IVA por el monto del sueldo;
2. si se eligió compensar, crea la compensación contra las ventas seleccionadas;
3. con los medios restantes, registra el pago (como `registrar_pago_proveedor_v3`) con categoría Sueldo.

Pantalla: ficha del interno → "Liquidar sueldo". Muestra el sueldo, la deuda de cuenta corriente ya tildada para compensar (se puede destildar o bajar el monto) y "A pagar" = sueldo − compensado, que se reparte en medios.

Si la deuda de cuenta corriente es mayor que el sueldo, se compensa hasta el sueldo y el resto queda pendiente en la cuenta.

### 2.5 Pagos y cobros desde Caja Gestión
- Pendiente de pago: botón **Pagar** por proveedor → `PagarProveedorModal` completo (varias facturas, varios medios, ajuste por redondeo, compensación si está vinculado).
- Pendiente de cobro: botón **Cobrar** por cliente → `CobrarClienteModal` completo (una o varias ventas, varios medios, compensación si está vinculado), sin salir de Caja Gestión.

### 2.6 Permisos
Todo es solo Gestión y solo administradores: RPC con chequeo de rol admin y botones ocultos para cajeros. Local no cambia.

---

## 3. Decisiones (confirmadas 2026-12-01)

| # | Decisión |
|---|---|
| D1 | Para dueñas **y** empleadas |
| D2 | Solo en Gestión, solo administradores |
| D3 | El sueldo se registra como categoría **Sueldo**, decidida por el sistema según el proveedor sea interno |
| D4 | Comprobante X de servicios por persona y período, pagado en el mismo paso |
| D5 | Compensación parcial o total por comprobante, combinable con otros medios |
| D6 | Cobro de una o varias ventas y pago de una o varias facturas, también desde Caja Gestión |

## 4. Fases

1. **Base:** vínculo, compensación, valores de enum, categoría Sueldo y `liquidar_sueldo`. Se prueba en una restauración local y se aplica con backup previo.
2. **Gestión, fichas:** "Habilitar como proveedora", medio Compensación en cobrar/pagar y pantalla "Liquidar sueldo".
3. **Gestión, Caja Gestión:** Pagar y Cobrar completos desde Pendiente de pago y Pendiente de cobro. Es independiente de 1 y 2: puede ir primero.
