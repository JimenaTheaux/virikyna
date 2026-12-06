# Diagnóstico: corregir un producto desde la fila de la factura, proveedor nuevo y Enter = Tab

Fecha: 06/12/2026. Pantalla: **Cargar factura de compra** (la misma planilla en Local y Gestión, `packages/shared/src/components/CargarFacturaCompraModal.tsx`). **Estado (06/12): puntos 1 y 3 implementados** (ver "Implementado" al final). Punto 2: la dueña confirmó que al cambiar de proveedor los márgenes **se actualizan** a los del proveedor nuevo, que es lo que ya hace hoy: sin cambios.

---

## 1. "Me equivoqué en el nombre y al corregirlo me dice que el producto ya existe"

### Qué pasa hoy

1. En la fila se escribe el código y el nombre, y con "+ Crear producto nuevo" se da de alta el producto. La fila queda **vinculada** a ese producto.
2. Al tocar la celda **Producto** para corregir el nombre, esa celda **no edita el producto: busca otro**. Apenas se tipea una letra, la fila se **desvincula** (`buscarPorProducto`, `ItemFacturaBusqueda.tsx:116`: pone `productoId: null`).
3. La fila queda como ítem libre, con el aviso "No está vinculado a un producto del inventario", y las opciones que quedan son buscar o **Crear producto nuevo**.
4. Ese alta nueva arranca con el **mismo código de barras** de la fila (`crearDesdeCampo`, `ItemFacturaBusqueda.tsx:189`), que ya pertenece al producto recién creado. Por eso aparece el aviso de código duplicado. Ese aviso solo ofrece **"Usar este producto existente"** (`accionExistente="usar"`), que vuelve a vincular la fila pero **no corrige el nombre**.

Conclusión: el nombre de la fila es solo un buscador. No hay forma de editar el producto desde la factura. Hoy hay que ir a Inventario, corregir el producto y volver a buscarlo en la fila.

Aclaración: el nombre se corrige en el **producto** (inventario), no en la factura. El ítem de la factura guarda el nombre del producto al momento de guardar.

### Arreglo propuesto

- **Botón "✎ Editar producto" en la fila** cuando está vinculada a un producto. Abre el formulario de producto de cada app **en modo edición** (Gestión: `ProductoFormModal` con `producto`; Local: `ProductoFormSheet`). Al guardar, la fila se vuelve a leer del inventario (lo mismo que ya hace `usarExistente`), así se actualizan nombre, marca, código y márgenes, y el aviso de precio.
  - Técnicamente: un render prop nuevo `editarProducto` junto a `crearProducto` (`ItemFacturaRow.tsx:31`), conectado en los dos `CargarFacturaCompraModal` de cada app. La tarjeta de celular de Inventario puede sumarlo después.
- **Aviso de código duplicado:** además de "Usar este producto existente", ofrecer **"Editar ese producto"**, que abre el existente en edición y al guardar deja la fila vinculada. Así, aunque se llegue por el camino de hoy, se puede corregir sin salir de la factura.
- Escribir en la celda Producto sigue buscando, como hoy: es la forma de cambiar de producto.

Sin cambios de base de datos. Afecta solo a `packages/shared` y a los formularios de producto de Local y Gestión.

---

## 2. Producto que venía de un proveedor y ahora entra por otro

**Confirmado: sí.** Al guardar una factura, para cada producto (`cargar_factura_compra`, última versión en `docs/72_orden_items_factura_compra.sql:268-296`):

| Qué | Qué pasa |
|---|---|
| **Costo** | Pasa a ser el precio unitario sin IVA de la factura, con el descuento de la línea aplicado. Si el producto está dos veces, vale la última línea. |
| **Proveedor** | Pasa a ser el de esta factura. |
| **Márgenes 1 y 2** | Si el proveedor **cambió**, se reemplazan por los **márgenes por defecto del proveedor nuevo**. Si es el mismo proveedor, quedan como estaban. |
| **Precio manual** | Si tenía uno (carga inicial), se borra y el precio sale de la fórmula. |
| **Precio de venta** | Se recalcula: costo × margen 1 × margen 2 × IVA. |

Antes de guardar, la fila ya muestra el aviso de cómo queda el precio de venta (`cambiosPrecioFactura`, `packages/shared/lib/precios.ts:197`, espejo de la función).

Excepciones:

- **Nota de crédito:** no toca nada del producto.
- **Nota de débito:** no cambia el costo, pero sí el proveedor y los márgenes, si el proveedor es otro.
- **Costo 0 en la línea:** no pisa el costo.

Si a un producto se le habían puesto márgenes a mano, al entrar por otro proveedor quedan los del proveedor nuevo. **Decisión de la dueña (06/12): así debe ser.**

---

## 3. Enter = Tab en la carga de factura

### Qué pasa hoy

El Enter = Tab de los pagos (`useEnterComoTab`, `packages/shared/lib/enterComoTab.ts`) se usa en pagos a proveedor, cobros, egresos, retiros, ajuste de stock, compensación y sueldos. **La carga de factura no lo usa.** Su formulario tiene un `onKeyDown` propio (`CargarFacturaCompraModal.tsx:762`) que **anula el Enter** en cualquier campo, para que el lector de códigos no guarde la factura a medio cargar. Por eso hoy Enter no hace nada, salvo en "Cód. barras", donde busca el código y pasa a la fila siguiente.

(La pestaña **Facturación** de Gestión, la de las ventas a facturar, es un listado con filtros y no un formulario. Si el pedido era por esa pantalla, hay que ver en qué campo quieren el Enter.)

### Arreglo propuesto

Cambiar el `onKeyDown` del formulario por `useEnterComoTab()`, con estos ajustes:

- **Cód. barras** conserva su Enter: buscar el código y, si lo encuentra, pasar a la fila siguiente. Se marca con `data-enter-tab="propio"`.
- **Producto:** hoy su Enter hace `preventDefault`, y eso bloquearía el Tab. Propuesta: con el desplegable abierto, Enter elige la primera sugerencia; sin desplegable, pasa a Marca.
- **Orden dentro de la fila:** Cód. barras → Producto → Marca → Cantidad → Precio s/IVA → Dto. % → Depósito → Cód. barras de la fila siguiente.
- **Última fila:** en los pagos, Enter en el último campo lleva al botón principal. Acá eso dejaría el foco en "Guardar factura" y un segundo Enter la guardaría. Propuesta: en el último campo de la última fila, Enter **agrega una fila nueva** (lo que ya hace el lector) y nunca va a "Guardar factura".
- Los campos de arriba (tipo, número, fechas) también pasan con Enter. El IVA y el ajuste por redondeo están **fuera** del `<form>`, así que el Enter no los alcanza. Si se los quiere incluir, hay que llevarlos adentro o darles un manejo propio.

Se comparte entre Local y Gestión: sale en Gestión al publicar y en Local con el próximo release.

---

## Resumen

| # | Pedido | Estado | Trabajo |
|---|---|---|---|
| 1 | Corregir el nombre desde la fila | Hoy no se puede: la celda busca, no edita | Botón "Editar producto" + "Editar ese producto" en el aviso de duplicado. Solo front. |
| 2 | Proveedor nuevo pisa precio y márgenes | **Sí**: costo, proveedor, márgenes del proveedor nuevo, precio recalculado | Nada, salvo que quieran conservar márgenes puestos a mano. |
| 3 | Enter = Tab en la factura | Hoy Enter está anulado (salvo en el código) | `useEnterComoTab` + reglas para código, producto y última fila. Solo front. |

---

## Implementado (06/12/2026)

- **✎ Editar producto** en la celda Producto de una fila vinculada (`ItemFacturaRow.tsx`, render prop `editarProducto`). Abre `ProductoFormModal` (Gestión) / `ProductoFormSheet` (Local, con el rol) en edición. Al guardar, la fila se vuelve a leer del inventario (nombre, marca, código, márgenes) y **conserva el precio unitario que ya tenía la fila** (`seleccionarProducto(p, conservarPrecio)`).
- **"Editar ese producto"** en el aviso de código duplicado del alta (`CodigoBarrasBox`, prop `onEditarDuplicado`, solo con `accionExistente="usar"`). Cierra el alta y abre el existente con el **nombre escrito en la fila** precargado (en edición, `nombreInicial` reemplaza al nombre guardado y marca "hay cambios"). Al guardar, la fila queda vinculada.
- **Enter = Tab** en la carga de factura: `useEnterComoTab(agregarItem)`. `manejarEnterComoTab` acepta `alUltimoCampo`: en el último campo del último ítem agrega una fila (nunca va a "Guardar factura"). Cód. barras vacío + Enter → Producto. Producto + Enter con sugerencias → elige la primera; sin sugerencias → Marca.
- **Tab cambia de fila** (pedido de la dueña, 06/12): Tab en "Depósito" (última celda) va a "Cód. barras" de la fila siguiente, o agrega una si es la última; saltea ✕ y los botones de avisos. Va en `onKeyDownCapture` porque el foco atrapado del Modal (`useFocoAtrapado`) corta la propagación del Tab antes de que llegue a React. Shift+Tab sigue normal.
- Virikyna Inventario (celular) no cambia: no pasa `editarProducto` y su formulario sigue frenando el Enter.
- Probado: tests de `enterComoTab` (nuevo caso `alUltimoCampo`), typecheck de las tres apps y E2E en Gestión con las escrituras bloqueadas (PATCH de productos simulado; ninguna factura guardada).
