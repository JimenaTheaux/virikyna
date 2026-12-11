// docs/80: ficha de un producto "solo para facturas" (hoy, SERVICIO DE ENVIO). Va arriba del bloque de
// precio, que queda deshabilitado: la base mantiene fijos costo, márgenes, precio, proveedor y stock
// mínimo aunque se manden, y rechaza cualquier movimiento de stock.
export function AvisoSoloFactura() {
  return (
    <p role="note" className="rounded bg-badge-amber-bg px-3 py-1.5 font-sans text-label-md text-badge-amber-text">
      Solo para facturas de compra: se usa para cargar el envío en la factura. No suma stock, no toma costo,
      márgenes ni precio de venta, y no aparece en Ventas.
    </p>
  )
}
