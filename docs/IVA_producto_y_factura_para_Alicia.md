# El IVA en Virikyna: el del producto y el de la factura

Alicia, el sistema guarda el IVA en **dos lugares distintos**, y cada uno sirve para algo diferente.
Cambiar uno **no cambia el otro**. Por eso a veces la ficha del producto dice que no lleva IVA y la
factura sí (o al revés).

---

## 1. El IVA del producto (la ficha)

Es el interruptor **"Lleva IVA"** de la ficha del producto.

**Sirve para una sola cosa: calcular el precio de venta.**

- **Encendido:** el precio de venta se calcula con el 21 % incluido.
- **Apagado (exento, por ejemplo los libros):** el precio de venta se calcula sin IVA, así que sale más barato.

Se cambia en la ficha del producto o en la pantalla de IVA de varios productos a la vez.

> Si el producto todavía tiene **precio manual** (de la carga inicial), cambiar el IVA no mueve el
> precio. Empieza a contar cuando el producto tiene costo, por ejemplo después de cargarle una factura.

## 2. El IVA de la factura (cada renglón)

Es la columna **IVA** de cada renglón en la carga de facturas de compra: **21 %** o **Exento**.

**Sirve para una sola cosa: calcular cuánto le debemos al proveedor** (el total de esa factura).

- Se puede elegir renglón por renglón (por ejemplo, libros exentos y juguetes con IVA en la misma factura).
- El selector de IVA de abajo de la factura **cambia todos los renglones a la vez**.
- Cambiar el tipo de comprobante (por ejemplo, de factura a remito) también vuelve a poner el IVA de todos los renglones.

---

## ¿Cómo se pasan datos entre uno y otro?

**De la ficha a la factura: una sola vez, al elegir el producto.**
Cuando agregás un producto a la factura, el renglón copia lo que dice la ficha en ese momento:

- Si el producto **no lleva IVA**, el renglón arranca en **Exento**.
- Si el producto **lleva IVA**, el renglón arranca con el IVA del comprobante (21 % en una factura o nota de crédito/débito, exento en un remito).

Después de eso, cada uno sigue por su lado.

**De la factura a la ficha: nunca.**
Guardar la factura actualiza el **costo** del producto (y el proveedor), pero **no le cambia el IVA**.
Aunque el renglón diga Exento, el producto sigue con el IVA que tenía en la ficha, y al revés.

## ¿Y si edito el producto desde la factura (el lápiz ✎)?

Es la misma ficha de siempre:

- El cambio **se guarda en el producto** y cambia su precio de venta.
- El **renglón de la factura que ya estaba cargado no cambia**. Si también querés cambiar el IVA de
  esa compra, cambialo en la columna IVA de ese renglón.

---

## Resumen

| Quiero cambiar... | Dónde lo cambio | ¿Cambia el otro? |
|---|---|---|
| El precio de venta (si lleva IVA o no) | **"Lleva IVA" en la ficha** | No: la factura queda igual |
| Cuánto le pago al proveedor en esa compra | **Columna IVA del renglón** (o el selector de abajo para todos) | No: el producto queda igual |

**Ejemplo:** un libro entra en una factura A con IVA, pero se vende sin IVA.
- En la factura, el renglón queda en **21 %** (es lo que cobró el proveedor).
- En la ficha, "Lleva IVA" queda **apagado** (para que el precio de venta no sume el 21 %).

Las dos cosas son correctas al mismo tiempo.
