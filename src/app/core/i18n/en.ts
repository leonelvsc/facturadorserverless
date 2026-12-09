/**
 * The app's texts in English, by their Spanish source (tr.ts), under the first file that uses each. Glossary:
 * comprobante and factura: invoice; caja: register, except the cash session of /cierre: cash drawer; cierre: closing;
 * punto de venta: point of sale; homologación: testing; clave fiscal, CUIT, DNI, CAE and monotributo stay. The names of
 * AFIP's own screens stay in Spanish, in «…»: that is what they say there.
 */
export const en = {
  // afip/call.ts
  'Respuesta inválida de AFIP (HTTP {0}): {1}': 'Invalid response from AFIP (HTTP {0}): {1}',
  'Respuesta inválida de AFIP (HTTP {0}): no es un SOAP Fault.':
    'Invalid response from AFIP (HTTP {0}): it is not a SOAP fault.',

  // afip/relay-signature.ts
  'No se pudo firmar el pedido con el certificado: {0}': 'The request could not be signed with the certificate: {0}',
  'La hora de este dispositivo difiere en más de 10 minutos de la hora real. Corregí la fecha y la hora del dispositivo y reintentá.':
    'This device\'s clock is more than 10 minutes off. Correct the device\'s date and time and try again.',
  'El certificado venció o todavía no es válido. Generá uno nuevo en la sección Certificado de Configuración.':
    'The certificate has expired or is not valid yet. Generate a new one under Certificate in Settings.',
  'El relay solo reenvía pedidos firmados con un certificado emitido por AFIP para este entorno (homologación o producción). Revisá que el certificado sea el que te dio AFIP.':
    'The relay only forwards requests signed with a certificate AFIP issued for this environment (testing or production). Check that the certificate is the one AFIP gave you.',
  'El CUIT del certificado no es el CUIT de este espacio de trabajo. Usá el certificado emitido para el CUIT de este espacio.':
    'The certificate\'s CUIT is not this workspace\'s CUIT. Use the certificate issued for this workspace\'s CUIT.',
  'El relay rechazó la firma del pedido ({0}). Recargá la página y reintentá.':
    'The relay refused the request\'s signature ({0}). Reload the page and try again.',
  'Para hablar con AFIP hace falta el certificado de este espacio de trabajo. Completá el asistente en Configuración.':
    'Talking to AFIP needs this workspace\'s certificate. Complete the wizard in Settings.',

  // afip/relay-transport.ts
  'AFIP no respondió en {0} ms': 'AFIP did not answer within {0} ms',
  'Error de red': 'Network error',

  // afip/wsaa-client.ts
  'AFIP ya emitió un ticket de acceso vigente para este certificado y servicio':
    'AFIP already issued an access ticket for this certificate and service, and it is still valid',

  // core/theme/theme-toggle.ts
  'Cambiar al tema oscuro': 'Switch to dark theme',
  'Cambiar al tema claro': 'Switch to light theme',

  // core/afip-context.ts
  'No hay un espacio de trabajo elegido': 'No workspace is chosen',
  'AFIP simulado (en tu navegador)': 'Simulated AFIP (in your browser)',

  // crypto/argon2.ts
  'Este dispositivo no pudo proteger la clave con la frase de acceso. Cerrá otras pestañas o apps y probá de nuevo.':
    'This device could not protect the key with the passphrase. Close other tabs or apps and try again.',
  'El cálculo de la clave en segundo plano falló': 'Deriving the key in the background failed',

  // crypto/cms.ts
  'El CMS no es SignedData': 'The CMS is not SignedData',

  // crypto/csr.ts
  '{0} puede tener hasta {1} caracteres para el certificado (tiene {2}).':
    '{0} can have up to {1} characters in the certificate (it has {2}).',
  'CUIT inválido: {0}': 'Invalid CUIT: {0}',
  'La razón social': 'The business name',
  'Falta la razón social de la empresa.': 'The business name is missing.',
  'El alias': 'The alias',
  'Falta el alias del certificado.': 'The certificate\'s alias is missing.',

  // crypto/keys.ts
  'La frase de acceso no es correcta': 'The passphrase is not correct',
  'La clave privada no es un PKCS#8 válido': 'The private key is not a valid PKCS#8 key',
  'La clave privada no es una clave RSA': 'The private key is not an RSA key',
  'La clave privada está cifrada. Exportala sin cifrar (por ejemplo: openssl pkey -in clave.key -out clave-sin-cifrar.key) y subí ese archivo; acá se vuelve a cifrar con tu frase.':
    'The private key is encrypted. Export it unencrypted (for example: openssl pkey -in key.key -out key-plain.key) and upload that file; it is encrypted again here with your passphrase.',
  'El archivo no es una clave privada en formato PEM (BEGIN PRIVATE KEY o BEGIN RSA PRIVATE KEY).':
    'The file is not a private key in PEM format (BEGIN PRIVATE KEY or BEGIN RSA PRIVATE KEY).',
  'Formato de clave cifrada no soportado': 'Unsupported encrypted key format',

  // crypto/pem.ts
  'No es un archivo PEM válido': 'Not a valid PEM file',

  // data/repos/caja-repo.ts
  'El efectivo retirado tiene que estar entre $ 0,00 y {0}.': 'The cash taken out has to be between $ 0,00 and {0}.',
  'Esta caja ya se cerró (cierre nº {0}), quizás en otra pestaña. Revisá los totales y confirmá de nuevo.':
    'This cash drawer was already closed (closing no. {0}), maybe in another tab. Check the totals and confirm again.',

  // domain/afip-codes.ts
  'IVA Responsable Inscripto': 'VAT registered',
  'IVA Sujeto Exento': 'VAT exempt',
  'Consumidor Final': 'Final consumer',
  'Responsable Monotributo': 'Monotributo taxpayer',
  'Sujeto No Categorizado': 'Uncategorized',
  'Proveedor del Exterior': 'Foreign supplier',
  'Cliente del Exterior': 'Foreign client',
  'IVA Liberado – Ley N° 19.640': 'VAT free, Law 19,640',
  'Monotributista Social': 'Social monotributo taxpayer',
  'IVA No Alcanzado': 'Not subject to VAT',
  'Monotributo Trabajador Independiente Promovido': 'Monotributo, promoted independent worker',

  // domain/afip/padron-codec.ts
  'Persona no encontrada en el padrón': 'Not found in the taxpayer registry',

  // domain/afip/wsaa-codec.ts
  'Ticket de acceso sin token o sign': 'Access ticket without token or sign',

  // domain/afip/wsfe-codec.ts
  'Respuesta sin FECAEDetResponse ni Errors': 'Response without FECAEDetResponse or Errors',

  // domain/afip/xml.ts
  'Respuesta XML inválida': 'Invalid XML response',
  '{0} numérico ausente o inválido': '{0} is missing or not a number',

  // domain/money.ts
  'Importe de AFIP inválido: "{0}"': 'Invalid amount from AFIP: "{0}"',

  // features/backup/backup-banner.ts
  'Aviso de backup': 'Backup notice',
  'No hiciste backup en las últimas 24 horas.': 'You have not made a backup in the last 24 hours.',
  'Hacer backup': 'Back up',
  'Listo: {0}': 'Done: {0}',
  'No se pudo hacer el backup. Probá de nuevo.': 'The backup failed. Try again.',

  // features/backup/backup-panel.ts
  'Último backup: {0}.': 'Last backup: {0}.',
  'Todavía no hiciste ningún backup.': 'You have not made a backup yet.',
  'El archivo .sql incluye tus datos y la clave cifrada con tu frase de acceso; guardalo en un lugar seguro.':
    'The .sql file holds your data and your key, encrypted with your passphrase; keep it somewhere safe.',
  'Carpeta de backups:': 'Backup folder:',
  '. Los backups se guardan solos, sin preguntar.': '. Backups are saved there on their own, without asking.',
  'Elegí una carpeta y los backups se guardan solos, sin preguntar.':
    'Choose a folder and backups are saved there on their own, without asking.',
  'Hacer backup ahora': 'Back up now',
  'Cambiar carpeta de backups': 'Change the backup folder',
  'Elegir carpeta de backups': 'Choose a backup folder',
  'Compartir backup': 'Share the backup',
  'Restaurar desde un backup': 'Restore from a backup',
  'Reemplaza todos los datos de este dispositivo por los del archivo. Antes de restaurar te pedimos que confirmes.':
    'Replaces all the data on this device with the file\'s. You will be asked to confirm first.',
  '¿Restaurar este backup?': 'Restore this backup?',
  'Se reemplazan todos los datos de este dispositivo por los de':
    'All the data on this device is replaced with the data in',
  '. No se puede deshacer.': '. This cannot be undone.',
  'Si facturaste después de este backup, esos comprobantes no van a aparecer acá: revisalos en AFIP antes de volver a facturar ventas abiertas.':
    'Invoices you issued after this backup will not show up here: check them in AFIP before invoicing open sales again.',
  'Cancelar': 'Cancel',
  'Restaurar': 'Restore',
  'Haciendo el backup…': 'Making the backup…',
  'Carpeta elegida. El próximo backup se guarda ahí.': 'Folder chosen. The next backup is saved there.',
  'Ese archivo es demasiado grande para ser un backup de Facturador.':
    'That file is too large to be a Facturador backup.',
  'Restaurando los datos…': 'Restoring the data…',
  'No se pudo completar la operación.': 'That could not be completed.',
  'Listo: {0} se guardó en tu carpeta de backups.': 'Done: {0} was saved in your backup folder.',
  'Listo: {0} se guardó con el menú de compartir.': 'Done: {0} was saved through the share menu.',
  'Listo: {0} se guardó en Descargas.': 'Done: {0} was saved in Downloads.',
  'Datos restaurados. La clave de firma de este dispositivo sigue en uso. {0}':
    'Data restored. This device\'s signing key is still in use. {0}',
  'Datos restaurados. Recuperá la clave de firma en la sección Certificado con la contraseña (frase de acceso) del backup. {0}':
    'Data restored. Recover the signing key under Certificate with the backup\'s password (its passphrase). {0}',
  'Datos restaurados. El backup no trae la clave de firma: configurá el certificado en la sección Certificado.':
    'Data restored. The backup has no signing key: set up the certificate under Certificate.',
  'Si AFIP no da un acceso nuevo (puede pasar durante hasta 12 h si este certificado se usó en otro dispositivo), la salida rápida es generar un certificado nuevo con otro alias.':
    'If AFIP does not grant new access (it can take up to 12 hours if this certificate was used on another device), the quick way out is a new certificate with another alias.',

  // features/backup/backup-service.ts
  'Se canceló el backup.': 'The backup was cancelled.',
  'El backup está listo. Tocá «Compartir backup» para guardarlo.':
    'The backup is ready. Press “Share the backup” to save it.',
  'Este navegador no permite elegir una carpeta.': 'This browser does not let you choose a folder.',
  'No hay un backup listo para compartir.': 'There is no backup ready to share.',
  'No hay un espacio de trabajo elegido.': 'No workspace is chosen.',

  // features/backup/sql-export.ts
  'Ese backup es de {0} y estás en {1}: no se puede restaurar acá.':
    'That backup is from {0} and you are in {1}: it cannot be restored here.',
  'Ese backup es de una versión más nueva de Facturador. Recargá la página para actualizar la app y volvé a probar.':
    'That backup is from a newer version of Facturador. Reload the page to update the app and try again.',
  'Ese backup tiene datos de la demo (AFIP simulado): no se puede restaurar en tu espacio con CUIT.':
    'That backup has demo data (simulated AFIP): it cannot be restored in your CUIT workspace.',
  'la demo': 'the demo',
  'tu espacio con CUIT': 'your CUIT workspace',
  'El archivo no es un backup de Facturador.': 'The file is not a Facturador backup.',

  // features/backup/storage-panel.ts
  '{0} de {1}': '{0} of {1}',
  'Parece una ventana privada.': 'This looks like a private window.',
  'Los datos se borran al cerrarla. Abrí Facturador en una ventana normal para no perder nada.':
    'Its data is deleted when you close it. Open Facturador in a normal window so you lose nothing.',
  'Almacenamiento seguro': 'Protected storage',
  'Activado': 'On',
  'No activado': 'Off',
  'Sin información': 'Unknown',
  'Espacio usado': 'Space used',
  'Sin almacenamiento seguro el navegador puede borrar los datos si le falta espacio. Instalá la app y hacé backups seguido.':
    'Without protected storage, the browser may delete the data when it runs out of space. Install the app and back up often.',
  'Activar almacenamiento seguro': 'Turn on protected storage',
  'Listo: el almacenamiento seguro está activado.': 'Done: protected storage is on.',
  'El navegador no lo concedió. Instalá la app o agregá este sitio a favoritos y probá de nuevo.':
    'The browser did not grant it. Install the app or bookmark this site and try again.',

  // features/caja/caja-figures.ts
  'Efectivo del cierre anterior': 'Cash from the previous closing',
  'Efectivo de esta caja': 'Cash from this period',
  'Efectivo en caja': 'Cash in the drawer',
  'Efectivo retirado': 'Cash taken out',
  'Quedó para la próxima caja': 'Left for the next period',
  'Total de la caja': 'Total for the period',
  'Comprobantes': 'Invoices',
  'Notas de crédito': 'Credit notes',
  'Factura {0}': 'Invoice {0}',

  // features/caja/caja-labels.ts
  'Sin medio de pago': 'No payment method',
  'Caja cerrada: cierre nº {0}.': 'Cash drawer closed: closing no. {0}.',
  '{0} Los totales cambiaron mientras confirmabas: se guardó un total de {1} y quedaron {2} de efectivo.':
    '{0} The totals changed while you were confirming: a total of {1} was saved, with {2} left in cash.',

  // features/caja/caja-page.ts
  'Caja abierta': 'Open cash drawer',
  'Cerrar caja': 'Close the drawer',
  'Calculando…': 'Calculating…',
  'Cierres anteriores': 'Previous closings',
  'Todavía no hay cierres.': 'No closings yet.',
  'Nº': 'No.',
  'Fecha y hora': 'Date and time',
  'Total': 'Total',
  'Efectivo que quedó': 'Cash left',
  'Acciones': 'Actions',
  'Ver cierre nº {0}': 'View closing no. {0}',
  'Ver': 'View',
  'Backup': 'Backup',
  'Guarda un archivo .sql con todos tus datos. Hacelo al cerrar el día y guardalo fuera de este dispositivo.':
    'Saves a .sql file with all your data. Do it at the end of the day and keep it off this device.',
  'Cierre nº {0}': 'Closing no. {0}',
  'Cerrar': 'Close',
  ' en {0}': ' in {0}',
  'Desde el cierre nº {0} del {1}': 'Since closing no. {0}, on {1}',
  'Desde el primer comprobante, del {0}': 'Since the first invoice, on {0}',
  'Todavía no hay comprobantes en esta caja': 'No invoices in this period yet',
  'Listo: {0}.': 'Done: {0}.',
  'No se pudo leer la caja. Recargá la página.': 'The cash drawer could not be read. Reload the page.',

  // features/caja/close-caja-dialog.ts
  'No hay efectivo para retirar.': 'There is no cash to take out.',
  'Queda para la próxima caja': 'Left for the next period',
  'Cerrando…': 'Closing…',
  'Ingresá un importe válido, por ejemplo 15000,50.': 'Enter a valid amount, for example 15000,50.',
  'No se pudo cerrar la caja. Probá de nuevo.': 'The cash drawer could not be closed. Try again.',

  // features/clients/clients-page.html
  'Clientes': 'Clients',
  'Para facturar a nombre de alguien. El consumidor final no necesita datos.':
    'For invoices in someone\'s name. A final consumer needs no details.',
  'Nuevo cliente': 'New client',
  'Buscar cliente': 'Find a client',
  'Nombre, CUIT o DNI': 'Name, CUIT or DNI',
  'Cargando clientes…': 'Loading clients…',
  'Todavía no hay clientes': 'No clients yet',
  'Cargá el primero para facturarle con sus datos.': 'Add the first one to invoice them with their details.',
  'Sin resultados': 'No results',
  'Ningún cliente coincide con “{0}”.': 'No client matches “{0}”.',
  'Clientes ({0})': 'Clients ({0})',
  'Nombre': 'Name',
  'Documento': 'ID number',
  'Condición frente al IVA': 'VAT status',
  'Correo': 'Email',
  'Sin identificar': 'Not identified',
  'Condición': 'VAT status',
  'Editar': 'Edit',
  'Editar cliente': 'Edit client',
  'Tipo de documento': 'ID type',
  'CUIL': 'CUIL',
  'Número': 'Number',
  'Buscando…': 'Searching…',
  'Buscar en AFIP': 'Look up in AFIP',
  'Configuración': 'Settings',
  'Razón social o nombre': 'Business or personal name',
  'Domicilio': 'Address',
  '(opcional)': '(optional)',
  'Guardar': 'Save',

  // features/clients/clients-page.ts
  'AFIP no encontró ese CUIT en el padrón. Revisalo o cargá los datos a mano.':
    'AFIP has no taxpayer with that CUIT. Check it or enter the details by hand.',
  'Ingresá la razón social o el nombre.': 'Enter the business or personal name.',
  'Ingresá el número de documento.': 'Enter the ID number.',
  'El CUIT no es válido: revisá los 11 dígitos.': 'The CUIT is not valid: check its 11 digits.',
  'El DNI tiene 7 u 8 dígitos.': 'A DNI has 7 or 8 digits.',
  'El correo no parece válido.': 'That does not look like an email address.',
  'No se pudieron leer los clientes. Recargá la página.': 'The clients could not be read. Reload the page.',
  'Para buscar en AFIP ingresá un CUIT válido de 11 dígitos.':
    'To look someone up in AFIP, enter a valid 11-digit CUIT.',
  'Completá los datos de la empresa y el certificado de AFIP en':
    'Complete the company\'s details and the AFIP certificate in',
  'Falta el certificado de AFIP para consultar el padrón. Cargalo en':
    'Looking someone up needs the AFIP certificate. Add it in',
  'Datos completados con el padrón de AFIP. Revisalos antes de guardar.':
    'Details filled in from AFIP\'s registry. Check them before saving.',
  'Cliente guardado: {0}.': 'Client saved: {0}.',
  'No se pudo guardar. Probá de nuevo.': 'It could not be saved. Try again.',

  // features/debug/cms-view.ts
  'Tamaño': 'Size',
  '{0} bytes': '{0} bytes',
  'Tipo de contenido': 'Content type',
  'Contenido firmado': 'Signed content',
  'Algoritmo de digest': 'Digest algorithm',
  'Algoritmo de firma': 'Signature algorithm',
  'Firmante': 'Signer',
  'CUIT del firmante': 'Signer\'s CUIT',
  'Emisor': 'Issuer',
  ' (autofirmado)': ' (self-signed)',
  'Serie del certificado': 'Certificate serial number',
  'Válido desde': 'Valid from',
  'Válido hasta': 'Valid until',
  'Atributos firmados': 'Signed attributes',
  'Firma (hex)': 'Signature (hex)',

  // features/debug/debug-drawer.html
  'Depuración de AFIP': 'AFIP debugging',
  'Alto del panel de depuración': 'Height of the debug panel',
  'Lo que sale de tu navegador, tal cual.': 'What leaves your browser, exactly as sent.',
  'Mostrar credenciales': 'Show credentials',
  'Limpiar': 'Clear',
  'Intercambios con AFIP': 'Exchanges with AFIP',
  'Intercambios con AFIP, el más reciente primero': 'Exchanges with AFIP, newest first',
  'Hora': 'Time',
  'Operación': 'Operation',
  'Destino': 'Destination',
  'Bytes enviados': 'Bytes sent',
  'bytes': 'bytes',
  'Bytes recibidos': 'Bytes received',
  'Estado': 'Status',
  'Todavía no hubo intercambios con AFIP.': 'No exchanges with AFIP yet.',
  'Simulador': 'Simulator',
  'Simular rechazo': 'Simulate a rejection',
  'Simular caída': 'Simulate an outage',
  'Detalle del intercambio': 'Exchange details',
  'Encabezados agregados': 'Added headers',
  'Texto firmado': 'Signed text',
  'El relay solo reenvía a AFIP pedidos firmados, con la clave privada no exportable, por un certificado emitido por AFIP para este entorno.':
    'The relay only forwards requests to AFIP that are signed, with the non-exportable private key, by a certificate AFIP issued for this environment.',
  'Sin respuesta: {0}.': 'No response: {0}.',
  'Sin respuesta.': 'No response.',
  'Elegí un intercambio para ver su detalle.': 'Choose an exchange to see its details.',
  'Nunca salió del navegador: clave privada (no exportable).':
    'Never left the browser: the private key (not exportable).',

  // features/debug/debug-drawer.ts
  'SOAP enviado': 'SOAP sent',
  'Firma del relay': 'Relay signature',
  'Respuesta': 'Response',
  'Ticket (TRA)': 'Ticket (TRA)',
  'CMS firmado': 'Signed CMS',
  'CMS decodificado': 'Decoded CMS',
  'No se pudo decodificar el CMS.': 'The CMS could not be decoded.',
  'Decodificando…': 'Decoding…',
  'Sin respuesta': 'No response',
  'Armado: el próximo FECAESolicitar será rechazado.': 'Armed: the next FECAESolicitar will be rejected.',
  'Armado: el próximo FECAESolicitar se autoriza en AFIP pero la respuesta se pierde.':
    'Armed: AFIP authorizes the next FECAESolicitar, but the response is lost.',

  // features/history/history-page.html
  'Facturas y notas de crédito emitidas, de la más nueva a la más vieja.':
    'Invoices and credit notes issued, newest first.',
  'Filtros': 'Filters',
  'Todos': 'All',
  'Entorno': 'Environment',
  'Desde': 'From',
  'Hasta': 'To',
  'Quitar filtros': 'Clear filters',
  'Cargando comprobantes…': 'Loading invoices…',
  'Ningún comprobante coincide con los filtros.': 'No invoice matches the filters.',
  'Cuando factures una venta, aparece acá con su PDF.': 'When you invoice a sale, it shows up here with its PDF.',
  'Comprobantes ({0})': 'Invoices ({0})',
  'Comprobante': 'Invoice',
  'Caja': 'Register',
  'Fecha': 'Date',
  'Cliente': 'Client',
  'Anulada': 'Voided',
  'PDF A4': 'A4 PDF',
  'de {0} {1}': 'of {0} {1}',
  'Ticket': 'Receipt',
  'Anular con nota de crédito': 'Void with a credit note',
  'Reintentar': 'Retry',
  'Volver a facturar la venta': 'Invoice the sale again',
  'de {0} rechazada': 'of rejected {0}',
  'Revisado: no es esta venta': 'Checked: not this sale',
  'Ver detalle': 'View details',
  '{0} (vence {1})': '{0} (expires {1})',
  'Revisalo en AFIP.': 'Check it in AFIP.',
  'Errores de AFIP': 'Errors from AFIP',
  'Observaciones de AFIP': 'Remarks from AFIP',
  'AFIP no devolvió observaciones ni errores.': 'AFIP returned no remarks or errors.',
  'Se emite una nota de crédito por el total de {0}': 'A credit note is issued for the full amount of {0}',
  '({0}) y la factura queda anulada. No se puede deshacer.': '({0}) and the invoice is voided. This cannot be undone.',
  'Emitir nota de crédito': 'Issue the credit note',
  'No cierres esta ventana mientras AFIP responde.': 'Do not close this window while AFIP answers.',
  'Listo': 'Done',
  'Confirmá que revisaste en AFIP el nº': 'Confirm that you checked in AFIP that no.',
  ': es otro comprobante, con otros datos, y no es esta venta.':
    'is another invoice, with other details, and not this sale.',
  'El número queda anotado en el detalle de este comprobante y la venta se puede volver a facturar con un número nuevo. Si en AFIP ese comprobante sí es esta venta, no lo marques: cerrá esta ventana.':
    'The number is noted in this invoice\'s details, and the sale can be invoiced again with a new number. If that invoice in AFIP is this sale, do not mark it: close this window.',
  'Marcar como revisado': 'Mark as checked',

  // features/history/history-page.ts
  '{0} {1} autorizada': '{0} {1} authorized',
  'Todavía no emitiste comprobantes en {0}': 'You have not issued any invoices in {0} yet',
  'Todavía no emitiste comprobantes': 'You have not issued any invoices yet',
  'No se pudieron leer los comprobantes. Recargá la página.': 'The invoices could not be read. Reload the page.',
  'Sin datos de la empresa': 'The company\'s details are missing',
  'No se pudo generar el PDF. Probá de nuevo.': 'The PDF could not be made. Try again.',
  '{0} {1} quedó revisada. Ya podés volver a facturar la venta.':
    '{0} {1} is marked as checked. You can invoice the sale again.',
  'No se pudo marcar como revisado. Probá de nuevo.': 'It could not be marked as checked. Try again.',
  'Emitiendo la nota de crédito': 'Issuing the credit note',
  'Reintentando': 'Retrying',
  'Reintentar comprobante': 'Retry the invoice',
  'Pendiente': 'Pending',
  'Autorizada': 'Authorized',
  'Rechazada': 'Rejected',
  'Sin confirmar': 'Unconfirmed',
  'Para revisar': 'To check',
  'AFIP ya tenía este número con otros datos, así que esta venta no quedó facturada con él. Entrá a “Consulta de comprobantes” en AFIP y compará ese comprobante con esta venta. Si no es esta venta, tocá “Revisado: no es esta venta” y vas a poder volver a facturarla.':
    'AFIP already had this number with other details, so this sale was not invoiced with it. Open “Consulta de comprobantes” in AFIP and compare that invoice with this sale. If it is not this sale, press “Checked: not this sale” and you will be able to invoice it again.',

  // features/history/register-label.ts
  'Esta caja': 'This register',
  'Punto de venta {0}': 'Point of sale {0}',

  // features/install/install-guides.ts
  'iPhone y iPad (Safari)': 'iPhone and iPad (Safari)',
  'Instalada desde Safari, la app conserva tus datos y funciona como cualquier otra.':
    'Installed from Safari, the app keeps your data and works like any other.',
  'Tocá Compartir': 'Tap Share',
  'Agregar a pantalla de inicio': 'Add to Home Screen',
  'Abrí Facturador desde tu pantalla de inicio': 'Open Facturador from your home screen',
  'Los backups se guardan con el menú de compartir (Archivos, iCloud Drive, AirDrop…).':
    'Backups are saved through the share menu (Files, iCloud Drive, AirDrop…).',
  'Mac (Safari)': 'Mac (Safari)',
  'Agregada al Dock, la app conserva tus datos y se abre en su propia ventana.':
    'Added to the Dock, the app keeps your data and opens in its own window.',
  'En el menú de Safari: Archivo → Agregar al Dock': 'In Safari\'s menu: File → Add to Dock',
  'Abrí Facturador desde el Dock': 'Open Facturador from the Dock',
  'Los backups se guardan con el menú de compartir.': 'Backups are saved through the share menu.',
  'Android (Chrome)': 'Android (Chrome)',
  'Instalada, la app queda en tu pantalla de inicio y conserva tus datos.':
    'Once installed, the app stays on your home screen and keeps your data.',
  'Tocá "Instalar app"': 'Tap “Install app”',
  'Los backups se guardan con el menú de compartir o se descargan.':
    'Backups are saved through the share menu or downloaded.',
  'Chrome, Edge o Brave en la computadora': 'Chrome, Edge or Brave on a computer',
  'Instalada, la app se abre en su propia ventana y con una carpeta de backups se guarda sola.':
    'Once installed, the app opens in its own window, and with a backup folder it saves itself.',
  'Tocá "Instalar"': 'Press “Install”',
  'Tocá "Elegir carpeta de backups" y dale permiso una vez': 'Press “Choose a backup folder” and allow it once',
  'Los backups se guardan solos en la carpeta que elijas.': 'Backups are saved on their own in the folder you choose.',
  'Firefox': 'Firefox',
  'Firefox no instala apps: pedile que no borre los datos del sitio.':
    'Firefox does not install apps: ask it not to delete this site\'s data.',
  'Tocá "Activar almacenamiento seguro"': 'Press “Turn on protected storage”',
  'Aceptá el permiso que muestra Firefox': 'Accept the permission Firefox shows',
  'Los backups se descargan como archivo: guardalos en un lugar seguro.':
    'Backups are downloaded as a file: keep them somewhere safe.',
  'Otro navegador': 'Another browser',
  'No podemos instalar la app en este navegador, pero podés usarla igual.':
    'The app cannot be installed in this browser, but you can still use it.',
  'Usá Chrome, Edge, Safari o Firefox actualizados para tener mejor protección':
    'Use an up-to-date Chrome, Edge, Safari or Firefox for better protection',

  // features/install/install-page.html
  'Instalar Facturador': 'Install Facturador',
  'Tus datos viven en este dispositivo. Instalar la app y hacer backups evita que el navegador los borre.':
    'Your data lives on this device. Installing the app and backing up keeps the browser from deleting it.',
  'Ya estás usando la app instalada. Solo falta hacer backups seguido.':
    'You are already using the installed app. All that is left is to back up often.',
  'Tu navegador': 'Your browser',
  'Instalar app': 'Install app',
  'Si no ves el botón, abrí el menú de Chrome y elegí "Instalar app".':
    'If you do not see the button, open Chrome\'s menu and choose “Install app”.',
  'Instalar': 'Install',
  'Si no ves el botón, usá el ícono de instalar en la barra de direcciones.':
    'If you do not see the button, use the install icon in the address bar.',
  'Carpeta actual:': 'Current folder:',
  'La configuración del certificado queda bloqueada hasta que abras la app instalada. La demo funciona igual, pero sus datos pueden borrarse.':
    'Setting up the certificate is locked until you open the installed app. The demo still works, but its data may be deleted.',
  'Almacenamiento': 'Storage',
  'Otros dispositivos': 'Other devices',
  'Volver al inicio': 'Back to the start page',

  // features/install/install-page.ts
  'Listo: Facturador se está instalando.': 'Done: Facturador is being installed.',
  'Instalación cancelada.': 'Installation cancelled.',
  'Carpeta elegida. Los backups se guardan ahí.': 'Folder chosen. Backups are saved there.',
  'No se pudo elegir la carpeta.': 'The folder could not be chosen.',
  'Listo: almacenamiento seguro activado.': 'Done: protected storage is on.',
  'Firefox no lo concedió. Probá de nuevo.': 'Firefox did not grant it. Try again.',

  // features/invoicing/checkout-dialog.html
  'Demo: AFIP simulado · sin validez fiscal': 'Demo: simulated AFIP · not a valid invoice',
  'Vto. CAE': 'CAE expires',
  'Código QR de AFIP del comprobante': 'AFIP\'s QR code for the invoice',
  'Descargar PDF': 'Download PDF',
  'Ticket 80 mm': '80 mm receipt',
  'Compartir': 'Share',
  'Imprimir': 'Print',
  'Nueva venta': 'New sale',
  'Medio de pago': 'Payment method',
  'Documento del cliente': 'Client\'s ID',
  'Desde {0}, AFIP pide el DNI o el CUIT del consumidor final.':
    'From {0} on, AFIP asks for the final consumer\'s DNI or CUIT.',
  'Tipo': 'Type',
  'Facturar {0}': 'Invoice {0}',

  // features/invoicing/checkout-dialog.ts
  '{0} autorizada': '{0} authorized',
  'Facturando: factura {0}': 'Issuing: invoice {0}',
  'Facturar: factura {0}': 'Issue: invoice {0}',
  'Ingresá el DNI o el CUIT del cliente.': 'Enter the client\'s DNI or CUIT.',

  // features/invoicing/invoice-format.ts
  'a asignar': 'to be assigned',
  'Nota de crédito {0}': 'Credit note {0}',
  'AFIP ya tiene el nº {0} con otros datos, así que esta venta no quedó facturada. Revisalo en Comprobantes: si no es esta venta, marcalo como revisado y volvé a facturarla.':
    'AFIP already has no. {0} with other details, so this sale was not invoiced. Check it under Invoices: if it is not this sale, mark it as checked and invoice the sale again.',
  'AFIP rechazó el comprobante. Corregí el problema y reintentá.':
    'AFIP rejected the invoice. Fix the problem and try again.',
  'AFIP no indicó el motivo.': 'AFIP gave no reason.',
  'AFIP no confirmó el comprobante {0}. Reintentá: primero se consulta si quedó autorizado, nunca se pide dos veces.':
    'AFIP did not confirm invoice {0}. Retry: it first checks whether it was authorized, and never asks for it twice.',
  'AFIP devolvió un error.': 'AFIP returned an error.',
  'El relay no envió el pedido a AFIP.': 'The relay did not send the request to AFIP.',
  'No hubo respuesta de AFIP. Revisá la conexión y reintentá.':
    'AFIP did not answer. Check the connection and try again.',
  'AFIP no dio acceso todavía.': 'AFIP has not granted access yet.',
  'No se pudo facturar.': 'The sale could not be invoiced.',
  'Efectivo': 'Cash',
  'Débito': 'Debit',
  'Crédito': 'Credit',
  'Transferencia': 'Transfer',
  'QR': 'QR',

  // features/invoicing/invoice-service.ts
  'La venta no tiene ítems.': 'The sale has no items.',
  'No se encontró la factura.': 'The invoice was not found.',
  'Ya se está emitiendo un comprobante. Esperá a que termine.':
    'An invoice is already being issued. Wait for it to finish.',
  'Completá los datos de la empresa en Configuración antes de facturar.':
    'Complete the company\'s details in Settings before invoicing.',
  'Los datos de la empresa son de la demo: elegí Homologación o Producción en Configuración antes de facturar.':
    'The company\'s details are the demo\'s: choose Testing or Production in Settings before invoicing.',
  'Falta el certificado de AFIP. Cargalo en Configuración antes de facturar.':
    'The AFIP certificate is missing. Add it in Settings before invoicing.',
  'Elegí el punto de venta de esta caja antes de facturar.': 'Choose this register\'s point of sale before invoicing.',

  // features/invoicing/issue-invoice.ts
  'Para facturar {0} a un consumidor final hace falta su DNI o CUIT.':
    'Invoicing {0} to a final consumer needs their DNI or CUIT.',
  'No hay importe para facturar.': 'There is no amount to invoice.',
  'No se encontró el comprobante.': 'The invoice was not found.',
  'Solo se puede anular una factura autorizada.': 'Only an authorized invoice can be voided.',
  'Esa factura es de otra caja: solo se puede anular desde la caja que la emitió.':
    'That invoice is another register\'s: only the register that issued it can void it.',
  'Esa factura es de {0} y estás en {1}: solo se puede anular desde su propio entorno.':
    'That invoice is from {0} and you are in {1}: it can only be voided from its own environment.',
  'Ese comprobante es de otra caja: se revisa desde la caja que lo emitió.':
    'That invoice is another register\'s: it is checked from the register that issued it.',
  'Ese comprobante no está para revisar.': 'That invoice does not need checking.',
  'documento {0}, total {1}, fecha {2}': 'ID {0}, total {1}, date {2}',
  'AFIP tiene el nº {0} con otros datos ({1}). Este comprobante tiene {2}.':
    'AFIP has no. {0} with other details ({1}). This invoice has {2}.',
  'nº probados: {0}': 'numbers tried: {0}',
  'sin número': 'no number',
  'sin detalle': 'no details',
  'Ese comprobante es de otro entorno de AFIP: no se puede emitir desde este.':
    'That invoice is from another AFIP environment: it cannot be issued from this one.',
  'Ese comprobante es de otra caja: solo se puede reintentar desde la caja que lo emitió.':
    'That invoice is another register\'s: only the register that issued it can retry it.',
  'Esta venta tiene un comprobante sin resolver en {0}: volvé a ese entorno para resolverlo.':
    'This sale has an unresolved invoice in {0}: go back to that environment to resolve it.',
  'AFIP no tiene este comprobante con los números pedidos antes ({0}).':
    'AFIP does not have this invoice under the numbers asked for before ({0}).',
  'AFIP no confirmó el comprobante después de {0} intentos (nº probados: {1}). Reintentá en unos minutos.':
    'AFIP did not confirm the invoice after {0} attempts (numbers tried: {1}). Retry in a few minutes.',
  'AFIP registró el nº {0} y no pudimos confirmar si es este comprobante. Reintentá cuando vuelva la conexión.':
    'AFIP recorded no. {0} and we could not confirm whether it is this invoice. Retry when the connection is back.',
  'No pudimos confirmar con AFIP si el comprobante quedó autorizado. Reintentá cuando vuelva la conexión.':
    'We could not confirm with AFIP whether the invoice was authorized. Retry when the connection is back.',
  'AFIP no pudo confirmar el comprobante ({0}). Reintentá en unos minutos.':
    'AFIP could not confirm the invoice ({0}). Retry in a few minutes.',
  'El nº {0} del punto de venta {1} lo tiene un comprobante de otra caja que todavía no se resolvió. Se resuelve desde la caja que lo emitió; mientras tanto, esta caja no puede usar ese número.':
    'No. {0} of point of sale {1} belongs to another register\'s invoice that is still unresolved. It is resolved from the register that issued it; meanwhile, this register cannot use that number.',
  'El nº {0} quedó tomado por otro comprobante que hay que revisar en Comprobantes.':
    'No. {0} is taken by another invoice that has to be checked under Invoices.',
  'No se encontró la factura que anula esta nota de crédito.': 'The invoice this credit note voids was not found.',
  'AFIP no registró este intento y se reemplazó por uno nuevo.':
    'AFIP did not record this attempt and a new one replaced it.',
  'AFIP no registró este número y quedó libre para otro comprobante. Volvé a facturar la venta.':
    'AFIP did not record this number, which is free for another invoice. Invoice the sale again.',
  'Demo': 'Demo',
  'Homologación': 'Testing',
  'Producción': 'Production',
  'Revisado: AFIP tiene este número con otros datos y no es esta venta, así que la venta se puede volver a facturar.':
    'Checked: AFIP has this number with other details and it is not this sale, so the sale can be invoiced again.',

  // features/invoicing/issue-progress.ts
  'Progreso de la factura': 'Invoice progress',
  'Consultando si quedó autorizado': 'Checking whether it was authorized',
  '(listo)': '(done)',
  'Conectando con AFIP': 'Connecting to AFIP',
  'Pidiendo el próximo número': 'Asking for the next number',
  'Pidiendo el CAE': 'Asking for the CAE',
  'Guardando el comprobante': 'Saving the invoice',
  'Conectando con AFIP…': 'Connecting to AFIP…',
  'Pidiendo el próximo número a AFIP…': 'Asking AFIP for the next number…',
  'Pidiendo el CAE a AFIP…': 'Asking AFIP for the CAE…',
  'AFIP no respondió a tiempo. Consultando si el comprobante quedó autorizado…':
    'AFIP did not answer in time. Checking whether the invoice was authorized…',
  'Autorizado. Guardando el comprobante…': 'Authorized. Saving the invoice…',

  // features/landing/landing-page.ts
  'Un punto de venta que emite facturas electrónicas de AFIP desde tu navegador. Tus datos y tu clave quedan en este dispositivo.':
    'A point of sale that issues AFIP electronic invoices (Argentina) from your browser. Your data and your key stay on this device.',
  'Probá la demo con datos de ejemplo y un AFIP simulado, o usalo con tu propio CUIT y certificado.':
    'Try the demo with sample data and a simulated AFIP, or use it with your own CUIT (Argentine tax ID) and certificate.',
  'Probar la demo': 'Try the demo',
  'Usar con mi CUIT': 'Use it with my CUIT',
  'Cómo instalarlo en tu dispositivo': 'How to install it on your device',
  'No se pudo abrir el espacio de trabajo. Recargá la página e intentá de nuevo.':
    'The workspace could not be opened. Reload the page and try again.',

  // features/open-sales/open-sales-page.ts
  'Ventas abiertas': 'Open sales',
  'Ventas que dejaste para después y presupuestos.': 'Sales you left for later, and quotes.',
  'Cargando ventas…': 'Loading sales…',
  'No hay ventas abiertas': 'There are no open sales',
  'Desde la pantalla de venta podés dejar una abierta o guardarla como presupuesto.':
    'From the sale screen you can leave a sale open or save it as a quote.',
  'Ir a vender': 'Go to the sale screen',
  'Ventas abiertas y presupuestos ({0})': 'Open sales and quotes ({0})',
  'Ítems': 'Items',
  'Actualizada': 'Updated',
  'Presupuesto': 'Quote',
  'Venta abierta': 'Open sale',
  'Continuar': 'Continue',
  'presupuesto de {0}': 'quote for {0}',
  'venta de {0}': 'sale for {0}',
  'Descartar': 'Discard',
  'Se descarta el presupuesto de {0} ({1}). No se puede recuperar.':
    'The quote for {0} ({1}) is discarded. It cannot be recovered.',
  'Se descarta la venta de {0} ({1}). No se puede recuperar.':
    'The sale for {0} ({1}) is discarded. It cannot be recovered.',
  'No se pudieron leer las ventas abiertas. Recargá la página.': 'The open sales could not be read. Reload the page.',
  '1 ítem': '1 item',
  '{0} ítems': '{0} items',
  'No se puede descartar: tiene un comprobante sin resolver. {0}':
    'It cannot be discarded: it has an unresolved invoice. {0}',
  'Presupuesto descartado': 'Quote discarded',
  'Venta descartada': 'Sale discarded',
  'No se pudo descartar. Probá de nuevo.': 'It could not be discarded. Try again.',
  'Reintentá el comprobante primero.': 'Retry the invoice first.',
  'Revisá el comprobante en Comprobantes primero.': 'Check the invoice under Invoices first.',

  // features/products/csv-import.ts
  'La primera fila debe ser: codigo,descripcion,precio,iva (separadas por coma o punto y coma).':
    'The first row must be: codigo,descripcion,precio,iva (separated by commas or semicolons).',
  'Se esperaban 4 columnas y hay {0}. Si el IVA lleva coma (10,5), escribilo entre comillas.':
    'Expected 4 columns and found {0}. If the VAT has a comma (10,5), put it in quotes.',
  'Falta el código.': 'The code is missing.',
  'Falta la descripción.': 'The description is missing.',
  'El precio "{0}" no es válido.': 'The price "{0}" is not valid.',
  'El IVA "{0}" no es válido. Usá 21, 10,5, 27, 5, 2,5, 0, exento o no_gravado.':
    'The VAT "{0}" is not valid. Use 21, 10,5, 27, 5, 2,5, 0, exento or no_gravado.',

  // features/products/iva-options.ts
  'Exento': 'Exempt',
  'No gravado': 'Not taxed',
  'IVA {0}': 'VAT {0}',
  'IVA desconocido: {0}': 'Unknown VAT: {0}',

  // features/products/products-page.html
  'Productos': 'Products',
  'El catálogo que ves al vender. Los precios incluyen IVA.': 'The catalog you see when selling. Prices include VAT.',
  'Importar CSV': 'Import CSV',
  'Nuevo producto': 'New product',
  'El CSV lleva la primera fila': 'The CSV\'s first row is',
  ', con coma o punto y coma. IVA: 21, 10,5, 27, 5, 2,5, 0, exento o no_gravado.':
    ', with commas or semicolons. VAT (iva): 21, 10,5, 27, 5, 2,5, 0, exento (exempt) or no_gravado (not taxed).',
  'Buscar producto': 'Find a product',
  'Código, código de barras o descripción': 'Code, barcode or description',
  'Cargando productos…': 'Loading products…',
  'Todavía no hay productos': 'No products yet',
  'Creá el primero o importá una lista desde un CSV.': 'Create the first one or import a list from a CSV.',
  'Ningún producto coincide con “{0}”.': 'No product matches “{0}”.',
  'Productos activos ({0})': 'Active products ({0})',
  'Descripción': 'Description',
  'Código': 'Code',
  'Precio': 'Price',
  'IVA': 'VAT',
  'Categoría': 'Category',
  'Tecla': 'Key',
  'Desactivar': 'Deactivate',
  'Editar producto': 'Edit product',
  'Código de barras': 'Barcode',
  'Precio final (con IVA)': 'Final price (with VAT)',
  'Tecla rápida': 'Quick key',
  'Ninguna': 'None',
  'Tecla {0}': 'Key {0}',
  'Importar productos': 'Import products',
  '1 producto listo para importar,': '1 product ready to import,',
  '{0} productos listos para importar,': '{0} products ready to import,',
  '1 error.': '1 error.',
  '{0} errores.': '{0} errors.',
  'Estas filas no se importan. Corregí el archivo y volvé a elegirlo si las necesitás.':
    'These rows are not imported. Fix the file and choose it again if you need them.',
  'Línea {0}: {1}': 'Line {0}: {1}',
  'Los productos con un código que ya existe se actualizan.': 'Products with a code that already exists are updated.',
  'Importando…': 'Importing…',
  'Importar {0}': 'Import {0}',

  // features/products/products-page.ts
  'Ya existe otro producto con ese código.': 'Another product already has that code.',
  'Ingresá el código.': 'Enter the code.',
  'Ingresá la descripción.': 'Enter the description.',
  'Ingresá un precio válido, por ejemplo 4.850,00.': 'Enter a valid price, for example 4.850,00.',
  'No se pudieron leer los productos. Recargá la página.': 'The products could not be read. Reload the page.',
  'Producto guardado: {0}.': 'Product saved: {0}.',
  'Producto desactivado: {0}. Las ventas anteriores no cambian.':
    'Product deactivated: {0}. Earlier sales do not change.',
  'No se pudo desactivar el producto.': 'The product could not be deactivated.',
  'No se pudo leer el archivo.': 'The file could not be read.',
  'Se importó 1 producto.': '1 product was imported.',
  'Se importaron {0} productos.': '{0} products were imported.',
  'La importación se detuvo después de {0} productos. Revisá el archivo y volvé a importarlo: los ya cargados se actualizan, no se duplican.':
    'The import stopped after {0} products. Check the file and import it again: those already loaded are updated, not duplicated.',

  // features/sale/client-labels.ts
  'Consumidor final': 'Final consumer',

  // features/sale/client-picker.html
  'Elegir cliente': 'Choose a client',
  'Buscar por nombre, CUIT o DNI': 'Search by name, CUIT or DNI',
  'Actual': 'Current',
  'No hay clientes que coincidan con “{0}”.': 'No clients match “{0}”.',
  'Enter elige el primero de la lista.': 'Enter chooses the first one on the list.',
  'Nombre o razón social': 'Personal or business name',
  'Volver a la lista': 'Back to the list',
  'Guardar y elegir': 'Save and choose',

  // features/sale/client-picker.ts
  'Ingresá el nombre o la razón social.': 'Enter the personal or business name.',
  'No se pudo guardar el cliente. Probá de nuevo.': 'The client could not be saved. Try again.',

  // features/sale/product-table.html
  'Buscar por código o descripción': 'Search by code or description',
  'No hay productos que coincidan con “{0}”.': 'No products match “{0}”.',
  'Todavía no hay productos. Cargalos en Productos.': 'No products yet. Add them under Products.',
  'Flechas arriba y abajo para elegir un producto y Enter para agregarlo. Para indicar la cantidad, escribila con un asterisco antes del código, por ejemplo 3*7790001.':
    'Use the up and down arrows to choose a product and Enter to add it. To set the quantity, type it with an asterisk before the code, for example 3*7790001.',
  'elegir': 'choose',
  'agregar': 'add',
  'antes del código: cantidad': 'before the code: quantity',
  'teclas rápidas': 'quick keys',

  // features/sale/product-table.ts
  'La cantidad tiene que ser mayor que cero.': 'The quantity has to be greater than zero.',
  '1 producto': '1 product',
  '{0} productos': '{0} products',

  // features/sale/quick-tiles.ts
  'Teclas rápidas': 'Quick keys',
  'Tecla libre': 'Free key',
  'Asignala en Productos': 'Assign it under Products',

  // features/sale/sale-page.html
  'Cliente:': 'Client:',
  ': ir al ticket': ': go to the ticket',
  'Venta': 'Sale',
  'Elegir el punto de venta': 'Choose the point of sale',
  'Hay una factura en curso para esta venta. Reintentá para resolverla antes de modificarla.':
    'An invoice is under way for this sale. Retry to resolve it before changing the sale.',
  'Reintentar factura': 'Retry the invoice',
  'AFIP ya tiene el número de la factura de esta venta con otros datos, así que la venta no quedó facturada. Revisala en Comprobantes: si no es esta venta, marcala como revisada y vas a poder facturarla de nuevo.':
    'AFIP already has this sale\'s invoice number with other details, so the sale was not invoiced. Check it under Invoices: if it is not this sale, mark it as checked and you will be able to invoice it again.',
  'Ir a Comprobantes': 'Go to Invoices',
  'Factura {0} · {1}': 'Invoice {0} · {1}',
  'Dejar abierto': 'Leave open',
  'Facturar': 'Invoice',

  // features/sale/sale-page.ts
  '{0} {1} emitida. Nueva venta.': '{0} {1} issued. New sale.',
  'Agregado: {0}, cantidad {1}. Total {2}.': 'Added: {0}, quantity {1}. Total {2}.',
  'Cliente: {0}, factura {1}.': 'Client: {0}, invoice {1}.',
  'Quitado: {0}. Total {1}.': 'Removed: {0}. Total {1}.',
  'Venta guardada en Ventas abiertas.': 'Sale saved under Open sales.',
  'Presupuesto guardado en Ventas abiertas.': 'Quote saved under Open sales.',
  'Esa venta ya no se puede editar: empezamos una nueva.': 'That sale can no longer be edited: here is a new one.',
  'No se pudo abrir la venta. Recargá la página.': 'The sale could not be opened. Reload the page.',

  // features/sale/sale-store.ts
  'No se pudo guardar la venta': 'The sale could not be saved',
  'Esta venta ya fue facturada o anulada en otra pestaña. Empezá una venta nueva.':
    'This sale was already invoiced or voided in another tab. Start a new sale.',
  'No se pudo guardar la venta. Se reintenta con el próximo cambio.':
    'The sale could not be saved. It is tried again with the next change.',

  // features/sale/ticket-preview.html
  'Vista previa del comprobante': 'Invoice preview',
  'DEMO – SIN VALIDEZ FISCAL': 'DEMO – NOT A VALID INVOICE',
  'Tu empresa': 'Your company',
  'Completá sus datos en Configuración.': 'Complete its details in Settings.',
  'Cód. {0}': 'Code {0}',
  'Factura': 'Invoice',
  'sin punto de venta': 'no point of sale',
  'nº a asignar': 'number to be assigned',
  'P.V. {0} nº a asignar': 'POS {0}, number to be assigned',
  'Condición IVA: {0}': 'VAT status: {0}',
  'Ítems de la venta': 'Items in the sale',
  'Cantidad': 'Quantity',
  'Importe': 'Amount',
  'Quitar': 'Remove',
  'Cantidad de {0}': 'Quantity of {0}',
  'Agregá productos con la búsqueda': 'Add products with the search',
  'o con las teclas rápidas.': 'or with the quick keys.',
  'IVA contenido (Ley 27.743): {0}': 'VAT included (Law 27,743): {0}',
  'CAE: se asigna al facturar': 'CAE: assigned when you invoice',

  // features/sale/ticket-preview.ts
  'Neto gravado': 'Net taxed amount',

  // features/setup/afip-guide.ts
  'Entrá a AFIP (ARCA) con tu clave fiscal y abrí el servicio «WSASS – Autogestión Certificados Homologación». Si no lo ves, adherilo desde el «Administrador de Relaciones de Clave Fiscal».':
    'Sign in to AFIP (ARCA) with your clave fiscal and open the service «WSASS – Autogestión Certificados Homologación». If you do not see it, add it from «Administrador de Relaciones de Clave Fiscal».',
  'Elegí «Nuevo certificado». En el nombre simbólico del DN (el alias o computador fiscal) escribí el mismo alias que usaste acá.':
    'Choose «Nuevo certificado». In the DN\'s symbolic name (the alias, or «computador fiscal»), type the same alias you used here.',
  'Abrí el archivo .csr con un editor de texto, copiá todo su contenido (incluidas las líneas BEGIN y END) y pegalo en el campo de la solicitud de certificado.':
    'Open the .csr file with a text editor, copy all of it (including the BEGIN and END lines) and paste it into the certificate request field.',
  'Presioná «Crear DN y obtener certificado». Copiá el certificado que aparece, pegalo en un archivo de texto nuevo y guardalo con extensión .crt.':
    'Press «Crear DN y obtener certificado». Copy the certificate that appears, paste it into a new text file and save it with the extension .crt.',
  'Entrá a «Crear autorización a servicio», elegí tu alias y tu CUIT como representado, y autorizá el servicio wsfe (Facturación electrónica).':
    'Open «Crear autorización a servicio», choose your alias, with your CUIT as the one represented, and authorize the service wsfe (Facturación electrónica).',
  'Repetí la autorización para el servicio ws_sr_constancia_inscripcion (Constancia de inscripción).':
    'Repeat the authorization for the service ws_sr_constancia_inscripcion (Constancia de inscripción).',
  'Volvé a esta pantalla y subí el archivo .crt.': 'Come back to this screen and upload the .crt file.',
  'Entrá a AFIP (ARCA) con tu clave fiscal (nivel 3 o superior) y abrí «Administración de Certificados Digitales». Si no lo ves, adherilo desde el «Administrador de Relaciones de Clave Fiscal».':
    'Sign in to AFIP (ARCA) with your clave fiscal (level 3 or higher) and open «Administración de Certificados Digitales». If you do not see it, add it from «Administrador de Relaciones de Clave Fiscal».',
  'Elegí el CUIT de la empresa y presioná «Agregar alias». Escribí el mismo alias que usaste acá y subí el archivo .csr que descargaste.':
    'Choose the company\'s CUIT and press «Agregar alias». Type the same alias you used here and upload the .csr file you downloaded.',
  'Entrá al alias recién creado («Ver») y descargá el certificado. Guardalo con extensión .crt.':
    'Open the alias you just created («Ver») and download the certificate. Save it with the extension .crt.',
  'Abrí el «Administrador de Relaciones de Clave Fiscal», elegí la empresa y presioná «Nueva relación».':
    'Open «Administrador de Relaciones de Clave Fiscal», choose the company and press «Nueva relación».',
  'Buscá el servicio de AFIP «Web Services» › «Facturación electrónica» (wsfe). Como representante, elegí el computador fiscal con tu alias y confirmá.':
    'Find AFIP\'s service «Web Services» › «Facturación electrónica» (wsfe). As the representative, choose the «computador fiscal» with your alias, and confirm.',
  'Repetí la nueva relación para el servicio ws_sr_constancia_inscripcion (Constancia de inscripción).':
    'Repeat the new relation for the service ws_sr_constancia_inscripcion (Constancia de inscripción).',

  // features/setup/certificate-setup.ts
  'El certificado no corresponde a la clave guardada en este navegador. Subí el .crt que AFIP generó con el CSR que descargaste acá.':
    'The certificate does not match the key saved in this browser. Upload the .crt AFIP made from the CSR you downloaded here.',
  'El certificado es del CUIT {0}, pero la empresa tiene el CUIT {1}.':
    'The certificate is for CUIT {0}, but the company\'s CUIT is {1}.',
  'El certificado no indica un CUIT (serialNumber «CUIT …»), y la empresa tiene el CUIT {0}.':
    'The certificate names no CUIT (serialNumber “CUIT …”), and the company\'s CUIT is {0}.',
  'La frase de acceso tiene que tener al menos {0} caracteres.': 'The passphrase needs at least {0} characters.',
  'El archivo no es un certificado en formato PEM (BEGIN CERTIFICATE). Subí el .crt que te dio AFIP.':
    'The file is not a certificate in PEM format (BEGIN CERTIFICATE). Upload the .crt AFIP gave you.',
  'No se pudo leer el certificado: el archivo está dañado o no es un certificado X.509.':
    'The certificate could not be read: the file is damaged or is not an X.509 certificate.',
  'Primero generá la clave y el CSR en este navegador.': 'First generate the key and the CSR in this browser.',
  'El certificado no corresponde a la clave privada que subiste.':
    'The certificate does not match the private key you uploaded.',
  'La clave privada no es una clave RSA válida.': 'The private key is not a valid RSA key.',
  'AFIP informa problemas en sus servidores ({0}).': 'AFIP reports problems on its servers ({0}).',
  'sin dato': 'no data',
  'Todavía no hay un certificado adjunto: completá el asistente para iniciar sesión en AFIP.':
    'No certificate is attached yet: complete the wizard to sign in to AFIP.',
  'No hay una copia de la clave para restaurar en este espacio de trabajo.':
    'This workspace has no copy of the key to restore.',
  'Completá y guardá primero los datos de la empresa.': 'Complete and save the company\'s details first.',

  // features/setup/certificate-wizard.html
  'La configuración del certificado no está disponible en este navegador.':
    'The certificate cannot be set up in this browser.',
  'Guardá primero los datos de la empresa: el certificado lleva el CUIT y la razón social.':
    'Save the company\'s details first: the certificate carries its CUIT and business name.',
  'Pasos del certificado': 'Certificate steps',
  '(completado)': '(completed)',
  'Leyendo el certificado guardado…': 'Reading the saved certificate…',
  'Recuperar con la contraseña del backup': 'Recover with the backup\'s password',
  'Los datos de este dispositivo traen la copia cifrada de tu clave y su certificado. Ingresá la contraseña del backup (la frase de acceso con la que creaste el certificado) y seguís usando el mismo certificado.':
    'This device\'s data has the encrypted copy of your key and its certificate. Enter the backup\'s password (the passphrase you created the certificate with) and keep using the same certificate.',
  'Contraseña del backup': 'Backup\'s password',
  'Recuperando la clave…': 'Recovering the key…',
  'Recuperar clave': 'Recover the key',
  'O obtené un certificado nuevo': 'Or get a new certificate',
  '¿Cómo querés obtener el certificado?': 'How do you want to get the certificate?',
  'Al adjuntar el certificado nuevo se reemplaza el actual. Hasta entonces se sigue usando el actual.':
    'Attaching the new certificate replaces the current one. Until then, the current one stays in use.',
  'Origen de la clave': 'Where the key comes from',
  'Generar en este navegador (recomendado)': 'Generate it in this browser (recommended)',
  'La clave privada se crea acá y nunca sale de este dispositivo. Descargás un pedido de certificado (CSR), lo cargás en AFIP y subís el certificado que te devuelve.':
    'The private key is created here and never leaves this device. You download a certificate request (CSR), submit it to AFIP and upload the certificate it gives you.',
  'Ya tengo certificado y clave': 'I already have a certificate and key',
  'Subís el .crt y la clave privada (.key, PEM sin cifrar) que ya usás con AFIP.':
    'You upload the .crt and the private key (.key, unencrypted PEM) you already use with AFIP.',
  'Alias y frase de acceso': 'Alias and passphrase',
  'Frase de acceso': 'Passphrase',
  'Alias del certificado': 'Certificate alias',
  'El nombre del computador fiscal en AFIP. Letras sin acentos, números y guiones, hasta {0} caracteres.':
    'The name of the «computador fiscal» in AFIP. Letters without accents, numbers and hyphens, up to {0} characters.',
  'La frase cifra la copia de respaldo de tu clave privada, la que viaja en los backups. La vas a necesitar para restaurar la clave en otro dispositivo o después de borrar los datos del navegador.':
    'The passphrase encrypts the spare copy of your private key, the one that travels in backups. You will need it to restore the key on another device or after clearing the browser\'s data.',
  'No se guarda en ningún lado: si la olvidás, no se puede recuperar. Anotala en un lugar seguro.':
    'It is not stored anywhere: if you forget it, it cannot be recovered. Write it down somewhere safe.',
  'Mostrar frase': 'Show passphrase',
  'Muestra la frase en la pantalla.': 'Shows the passphrase on the screen.',
  'Al menos {0} caracteres. Mejor varias palabras que una sola.':
    'At least {0} characters. Several words are better than one.',
  'Repetí la frase de acceso': 'Repeat the passphrase',
  'Generando clave…': 'Generating the key…',
  'Generar clave y CSR': 'Generate key and CSR',
  'Volver': 'Back',
  'Pedí el certificado a AFIP': 'Ask AFIP for the certificate',
  'Los datos de este dispositivo traen la copia cifrada de tu clave anterior. Si tenés su contraseña, podés seguir usando ese certificado en lugar de pedir uno nuevo.':
    'This device\'s data has the encrypted copy of your previous key. If you have its password, you can keep using that certificate instead of asking for a new one.',
  'Hay un certificado nuevo esperando el .crt de AFIP. Hasta que lo adjuntes se sigue usando el actual.':
    'A new certificate is waiting for AFIP\'s .crt. Until you attach it, the current one stays in use.',
  'La clave nueva ya está guardada en este navegador. Descargá el pedido de certificado (CSR) para el alias':
    'The new key is saved in this browser. Download the certificate request (CSR) for the alias',
  'y seguí estos pasos en AFIP ({0}):': 'and follow these steps in AFIP ({0}):',
  'Descargar {0}.csr': 'Download {0}.csr',
  'La clave ya está guardada en este navegador, pero el pedido de certificado (CSR) ya no está disponible. Si no lo tenés, descartá la clave nueva y generá otra.':
    'The key is saved in this browser, but the certificate request (CSR) is no longer available. If you do not have it, discard the new key and generate another.',
  'Subí el certificado': 'Upload the certificate',
  'Certificado de AFIP (.crt)': 'AFIP certificate (.crt)',
  'El archivo que guardaste en AFIP. Empieza con BEGIN CERTIFICATE.':
    'The file you saved in AFIP. It starts with BEGIN CERTIFICATE.',
  'Revisando el certificado…': 'Checking the certificate…',
  'Adjuntar certificado': 'Attach certificate',
  'Volver al certificado actual': 'Back to the current certificate',
  'Descartar la clave nueva': 'Discard the new key',
  'Si ya cargaste el CSR en AFIP y descartás la clave, el certificado que te dé AFIP ya no se va a poder usar.':
    'If you already submitted the CSR to AFIP and you discard the key, the certificate AFIP gives you can no longer be used.',
  'Subí tu clave y tu certificado': 'Upload your key and your certificate',
  'Clave privada (.key)': 'Private key (.key)',
  'En formato PEM y sin cifrar: empieza con BEGIN PRIVATE KEY o BEGIN RSA PRIVATE KEY. Acá se vuelve a cifrar con tu frase.':
    'In PEM format and unencrypted: it starts with BEGIN PRIVATE KEY or BEGIN RSA PRIVATE KEY. It is encrypted again here with your passphrase.',
  'Certificado (.crt)': 'Certificate (.crt)',
  'El certificado que AFIP emitió para esa clave. Empieza con BEGIN CERTIFICATE.':
    'The certificate AFIP issued for that key. It starts with BEGIN CERTIFICATE.',
  'Importar clave y certificado': 'Import key and certificate',
  'Certificado listo: probá la conexión': 'Certificate ready: test the connection',
  'Certificado en uso': 'Certificate in use',
  'Hay un certificado nuevo esperando el .crt': 'A new certificate is waiting for its .crt',
  'La clave nueva (alias': 'The new key (alias',
  ') espera el certificado de AFIP. Hasta que lo adjuntes se sigue usando el certificado actual.':
    ') is waiting for AFIP\'s certificate. Until you attach it, the current certificate stays in use.',
  'Adjuntar el certificado nuevo': 'Attach the new certificate',
  'Alias': 'Alias',
  'Válido': 'Valid',
  'del {0} al {1}': 'from {0} to {1}',
  'El certificado venció el {0}. Generá uno nuevo.': 'The certificate expired on {0}. Generate a new one.',
  'El certificado es del CUIT {0} y la empresa tiene el CUIT {1}. Corregí el CUIT de la empresa o reemplazá el certificado.':
    'The certificate is for CUIT {0} and the company\'s CUIT is {1}. Correct the company\'s CUIT or replace the certificate.',
  'En la demo se usa un certificado autofirmado creado en tu navegador. El AFIP simulado lo acepta; el real, no.':
    'The demo uses a self-signed certificate created in your browser. The simulated AFIP accepts it; the real one does not.',
  'Es un certificado autofirmado: AFIP lo va a rechazar. Subí el .crt que te dio AFIP.':
    'This is a self-signed certificate: AFIP will reject it. Upload the .crt AFIP gave you.',
  'Probando…': 'Testing…',
  'Probar conexión': 'Test the connection',
  'Reemplazar certificado': 'Replace the certificate',
  'Probando la conexión con AFIP…': 'Testing the connection to AFIP…',
  'Conexión con AFIP correcta.': 'The connection to AFIP works.',
  'La prueba encontró problemas.': 'The test found problems.',
  'Resultado de la prueba de conexión': 'Result of the connection test',
  'Servicio de facturación (FEDummy): {0}': 'Invoicing service (FEDummy): {0}',
  'responde': 'answers',
  'no responde': 'does not answer',
  'Inicio de sesión (WSAA): {0}': 'Sign-in (WSAA): {0}',
  'correcto': 'works',
  'falló': 'failed',
  'Puntos de venta habilitados:': 'Enabled points of sale:',
  'ninguno': 'none',
  '(bloqueados o dados de baja:': '(blocked or closed:',

  // features/setup/certificate-wizard.ts
  '(sin alias)': '(no alias)',
  '(sin CUIT)': '(no CUIT)',
  'El navegador no pudo completar la operación ({0}). Probá de nuevo.':
    'The browser could not complete that ({0}). Try again.',
  'No se pudo completar la operación. Probá de nuevo.': 'That could not be completed. Try again.',
  'Ingresá un alias para el certificado.': 'Enter an alias for the certificate.',
  'El alias puede tener hasta {0} caracteres.': 'The alias can have up to {0} characters.',
  'Usá solo letras sin acentos, números, guiones o guiones bajos, sin espacios.':
    'Use only letters without accents, numbers, hyphens or underscores, with no spaces.',
  'Ingresá una frase de acceso.': 'Enter a passphrase.',
  'La frase tiene que tener al menos {0} caracteres.': 'The passphrase needs at least {0} characters.',
  'Repetí la frase de acceso.': 'Repeat the passphrase.',
  'Las dos frases no coinciden.': 'The two passphrases do not match.',
  'No se pudo leer el certificado guardado en este navegador. Recargá la página.':
    'The certificate saved in this browser could not be read. Reload the page.',
  'Ingresá la contraseña del backup.': 'Enter the backup\'s password.',
  '«{0}» es demasiado grande para ser un certificado.': '“{0}” is too large to be a certificate.',
  '«{0}» es demasiado grande para ser una clave.': '“{0}” is too large to be a key.',
  'Elegí el archivo .crt que te dio AFIP.': 'Choose the .crt file AFIP gave you.',
  'Elegí el archivo de la clave privada.': 'Choose the private key file.',
  'Elegí el archivo del certificado.': 'Choose the certificate file.',
  'Origen': 'Source',
  'Certificado': 'Certificate',
  'Conexión': 'Connection',

  // features/setup/company-form.ts
  'Razón social': 'Business name',
  'Como figura en AFIP. Va en el certificado y en las facturas.':
    'As it appears in AFIP. It goes on the certificate and the invoices.',
  'Domicilio comercial': 'Business address',
  'El que se imprime en las facturas.': 'The one printed on invoices.',
  'Inicio de actividades': 'Start of activities',
  'Figura en tu constancia de inscripción.': 'It is on your «constancia de inscripción».',
  'Ingresos Brutos (IIBB)': 'Gross income tax (IIBB)',
  'Número de inscripción. Si es igual al CUIT, repetilo.':
    'Registration number. If it is the same as the CUIT, repeat it.',
  'Guardar empresa': 'Save company',
  'En la demo el CUIT es fijo: el certificado simulado está emitido para él.':
    'In the demo the CUIT is fixed: the simulated certificate is issued for it.',
  'Ya hay comprobantes emitidos con este CUIT, así que no se puede cambiar: quedarían mezclados con los de otro CUIT.':
    'Invoices were already issued with this CUIT, so it cannot change: they would mix with another CUIT\'s.',
  '11 dígitos, con o sin guiones.': '11 digits, with or without hyphens.',
  'Ingresá el CUIT de la empresa.': 'Enter the company\'s CUIT.',
  'Ingresá la razón social.': 'Enter the business name.',
  'Ingresá el domicilio comercial.': 'Enter the business address.',
  'Ingresá la fecha de inicio de actividades.': 'Enter the date activities started.',
  'Ingresá el número de Ingresos Brutos.': 'Enter the gross income tax number.',
  'Ya hay comprobantes emitidos con este CUIT, así que no se puede cambiar.':
    'Invoices were already issued with this CUIT, so it cannot change.',
  'Datos de la empresa guardados.': 'Company details saved.',
  'No se pudieron guardar los datos de la empresa. Probá de nuevo.':
    'The company\'s details could not be saved. Try again.',
  'Responsable inscripto': 'VAT registered (responsable inscripto)',
  'Emite facturas A y B.': 'Issues A and B invoices.',
  'Monotributo': 'Monotributo',
  'Emite facturas C.': 'Issues C invoices.',

  // features/setup/connection-messages.ts
  'al alias «{0}»': 'for the alias “{0}”',
  'al alias del certificado': 'for the certificate\'s alias',
  'El certificado no tiene autorizado el servicio de facturación. En WSASS, usá «Crear autorización a servicio» para autorizar wsfe {0} y volvé a probar.':
    'The certificate is not authorized for the invoicing service. In WSASS, use «Crear autorización a servicio» to authorize wsfe {0} and test again.',
  'El certificado no tiene autorizado el servicio de facturación. En el «Administrador de Relaciones de Clave Fiscal», creá una nueva relación que delegue el servicio wsfe (Facturación electrónica) {0} y volvé a probar.':
    'The certificate is not authorized for the invoicing service. In «Administrador de Relaciones de Clave Fiscal», create a new relation that delegates the service wsfe (Facturación electrónica) {0} and test again.',
  'AFIP ya entregó un ticket de acceso para este certificado en las últimas horas y no da otro hasta que venza. {0}':
    'AFIP issued an access ticket for this certificate in the last few hours and gives no other until it expires. {0}',
  'AFIP no reconoce el certificado: no lo emitió AFIP. Subí el .crt que te dio AFIP para este alias, no un certificado autofirmado ni uno de otro entorno. {0}':
    'AFIP does not recognize the certificate: AFIP did not issue it. Upload the .crt AFIP gave you for this alias, not a self-signed one or one from another environment. {0}',
  'El certificado venció. Generá uno nuevo desde este asistente. {0}':
    'The certificate has expired. Generate a new one with this wizard. {0}',
  'AFIP respondió {0}: {1}': 'AFIP answered {0}: {1}',
  'AFIP respondió {0}': 'AFIP answered {0}',
  'No se pudo hablar con AFIP: {0}': 'AFIP could not be reached: {0}',
  'Esperá a que venza (como máximo 12 h) o, para no esperar, generá un certificado nuevo con otro alias en la sección Certificado de Configuración.':
    'Wait for it to expire (12 hours at most) or, to avoid waiting, generate a new certificate with another alias under Certificate in Settings.',

  // features/setup/demo-reset.ts
  'Volvé a los datos de ejemplo: se borran las ventas, los comprobantes y los cambios que hiciste en la demo, y se crea un certificado de demo nuevo.':
    'Go back to the sample data: the sales, invoices and changes you made in the demo are deleted, and a new demo certificate is created.',
  'Restablecer demo': 'Reset the demo',
  '¿Restablecer la demo?': 'Reset the demo?',
  'Se borran las ventas, los comprobantes y los cambios de la demo, y se cargan otra vez los datos de ejemplo. No se puede deshacer.':
    'The demo\'s sales, invoices and changes are deleted, and the sample data is loaded again. This cannot be undone.',
  'Restablecer': 'Reset',
  'Restableciendo la demo…': 'Resetting the demo…',
  'La demo volvió a los datos de ejemplo.': 'The demo is back to its sample data.',
  'No se pudo restablecer la demo. Recargá la página e intentá de nuevo.':
    'The demo could not be reset. Reload the page and try again.',

  // features/setup/environment-picker.ts
  'Todavía no se puede cambiar de entorno: en {0} hay comprobantes sin confirmar ({1}). AFIP pudo haberlos autorizado y solo se pueden consultar desde este entorno: reintentalos en Comprobantes y después cambiá de entorno.':
    'You cannot change environment yet: {0} has unconfirmed invoices ({1}). AFIP may have authorized them, and they can only be checked from this environment: retry them under Invoices and then change environment.',
  'Guardá primero los datos de la empresa.': 'Save the company\'s details first.',
  'Servidores de AFIP': 'AFIP servers',
  'Para probar: los comprobantes no tienen validez fiscal.':
    'For testing (homologación): its invoices are not valid for tax purposes.',
  'Comprobantes reales, con validez fiscal.': 'Real invoices, valid for tax purposes.',
  'En producción cada factura es real': 'In production, every invoice is real',
  'Queda registrada en AFIP con validez fiscal. Necesitás un punto de venta habilitado para web services y un certificado emitido en producción: el de homologación no sirve.':
    'It is recorded in AFIP and valid for tax purposes. You need a point of sale enabled for web services and a certificate issued in production: the testing one does not work.',
  'Este espacio de trabajo usa un solo certificado. Al pasar a producción generás uno nuevo en la sección Certificado, y ese reemplaza al de homologación.':
    'This workspace uses a single certificate. When you move to production you generate a new one under Certificate, and it replaces the testing one.',
  'Guardar entorno': 'Save environment',
  'No hubo cambios.': 'Nothing changed.',
  'homologación': 'testing',
  'producción': 'production',
  'Entorno guardado: {0}. Este espacio de trabajo usa un solo certificado y el de {1} no sirve acá: generá uno nuevo en la sección Certificado (reemplaza al actual) y después probá la conexión.':
    'Environment saved: {0}. This workspace uses a single certificate, and the {1} one does not work here: generate a new one under Certificate (it replaces the current one) and then test the connection.',
  'No se pudo guardar el entorno. Probá de nuevo.': 'The environment could not be saved. Try again.',

  // features/setup/join-group.ts
  '1 cliente': '1 client',
  '{0} clientes': '{0} clients',
  '1 comprobante': '1 invoice',
  '{0} comprobantes': '{0} invoices',
  'Listo: se copiaron la empresa, {0}, {1} y {2} de {3}. Ahora generá el certificado de esta caja.':
    'Done: the company, {0}, {1} and {2} were copied from {3}. Now generate this register\'s certificate.',
  '¿Ya usás Facturador en otra caja de este negocio? Unite a su grupo y se copian la empresa, los productos, los clientes y los comprobantes.':
    'Do you already use Facturador on another register of this business? Join its group, and the company, products, clients and invoices are copied.',
  'Código de vinculación': 'Pairing code',
  'Está en la otra caja, en Cajas, con «Mostrar código». En esa caja tocá también «Emparejar una caja nueva».':
    'It is on the other register, under Registers, with “Show code”. On that register, also press “Pair a new register”.',
  'Nombre de esta caja': 'This register\'s name',
  'Así la ven las otras cajas. Por ejemplo: Caja mostrador.':
    'How the other registers see it. For example: Front counter.',
  'Unirse': 'Join',
  'Ingresá el código de vinculación de la otra caja.': 'Enter the other register\'s pairing code.',
  'Usá hasta {0} caracteres.': 'Use up to {0} characters.',
  'Conectando con la otra caja…': 'Connecting to the other register…',
  'Esperando que la otra caja permita la unión…': 'Waiting for the other register to let this one join…',
  'Copiando los datos…': 'Copying the data…',
  'No se pudo conectar con la otra caja. Probá con las dos en la misma red, o configurá esta caja a mano. Revisá también que la fecha y la hora de esta caja sean correctas.':
    'The other register could not be reached. Try with both on the same network, or set this register up by hand. Also check that this register\'s date and time are right.',
  'No hay ninguna caja esperando con ese código. En la otra caja, abrí Cajas, tocá «Emparejar una caja nueva» y probá de nuevo.':
    'No register is waiting with that code. On the other register, open Registers, press “Pair a new register” and try again.',
  'La otra caja rechazó la unión.': 'The other register turned this one down.',
  'Se cortó la conexión antes de terminar de copiar. No se guardó nada en esta caja: probá de nuevo.':
    'The connection dropped before the copy finished. Nothing was saved on this register: try again.',
  'La otra caja está ocupada con otro emparejamiento. Probá de nuevo en un minuto.':
    'The other register is busy with another pairing. Try again in a minute.',
  'Este navegador no pudo preparar una conexión directa con la otra caja. Probá unirte desde Chrome o Edge.':
    'This browser could not prepare a direct connection to the other register. Try joining from Chrome or Edge.',
  'La otra caja cerró el emparejamiento antes de conectarse. Mirá qué dice en esa caja y probá de nuevo.':
    'The other register closed the pairing before it connected. See what that register says and try again.',
  'No se pudo unir esta caja al grupo. Probá de nuevo.': 'This register could not join the group. Try again.',
  'Ingresá el nombre de esta caja.': 'Enter this register\'s name.',

  // features/setup/point-of-sale-picker.ts
  'Esta caja todavía no tiene punto de venta.': 'This register has no point of sale yet.',
  'Ahora se factura con el punto de venta': 'Invoices are now issued with point of sale',
  'Punto de venta para facturar': 'Point of sale for invoicing',
  'Otro número': 'Another number',
  'Número de punto de venta': 'Point of sale number',
  'Entre 1 y 99999, como figura en AFIP.': 'Between 1 and 99999, as it appears in AFIP.',
  'AFIP no devolvió puntos de venta habilitados para web services. En homologación podés usar cualquier número, por ejemplo 1. En producción, dalo de alta en «Administración de puntos de venta y domicilios» con el sistema «RECE para aplicativo y web services» (o «Factura electrónica – Monotributo – Web services»).':
    'AFIP returned no points of sale enabled for web services. In testing you can use any number, for example 1. In production, register one in «Administración de puntos de venta y domicilios» with the system «RECE para aplicativo y web services» (or «Factura electrónica – Monotributo – Web services»).',
  'Consultar en AFIP': 'Look up in AFIP',
  'Guardar punto de venta': 'Save point of sale',
  'Ingresá el número de punto de venta.': 'Enter the point of sale number.',
  'El punto de venta es un número entre 1 y 99999.': 'The point of sale is a number between 1 and 99999.',
  'Habilitado en AFIP': 'Enabled in AFIP',
  'Habilitado en AFIP, ya lo usa {0}': 'Enabled in AFIP, already used by {0}',
  'Habilitado en AFIP, ya lo usan {0}': 'Enabled in AFIP, already used by {0}',
  'Consultando a AFIP…': 'Asking AFIP…',
  'AFIP devolvió 1 punto de venta habilitado.': 'AFIP returned 1 enabled point of sale.',
  'AFIP devolvió {0} puntos de venta habilitados.': 'AFIP returned {0} enabled points of sale.',
  'No se pudo consultar a AFIP. Probá de nuevo.': 'AFIP could not be asked. Try again.',
  'Punto de venta guardado: {0}.': 'Point of sale saved: {0}.',
  'No se pudo guardar el punto de venta. Probá de nuevo.': 'The point of sale could not be saved. Try again.',

  // features/setup/setup-page.html
  'Estás en la demo: los datos son de ejemplo y AFIP está simulado en tu navegador.':
    'You are in the demo: the data is made up and AFIP is simulated in your browser.',
  'Tus datos, tu clave y tu certificado quedan en este dispositivo.':
    'Your data, your key and your certificate stay on this device.',
  'Unirse a un grupo de cajas': 'Join a group of registers',
  'Empresa': 'Company',
  'Para guardar tu clave y tu certificado, primero instalá Facturador: en una pestaña de Safari el navegador puede borrar los datos.':
    'To keep your key and certificate, install Facturador first: in a Safari tab, the browser may delete the data.',
  'Ver cómo instalar': 'See how to install it',
  'Punto de venta': 'Point of sale',
  'Backups': 'Backups',
  'Cómo instalar Facturador': 'How to install Facturador',

  // features/shell/shell.html
  'Saltar al contenido': 'Skip to content',
  'Ventana privada: la demo se borra al cerrarla.': 'Private window: the demo is deleted when you close it.',
  'Ventana privada': 'Private window',
  'Estás en una ventana privada: todo lo que cargues se borra al cerrarla. Abrí Facturador en una ventana normal para usarlo con tu CUIT.':
    'You are in a private window: everything you enter is deleted when you close it. Open Facturador in a normal window to use it with your CUIT.',
  'Continuar igual (entiendo el riesgo)': 'Continue anyway (I understand the risk)',

  // features/shell/top-bar.html
  'Principal': 'Main',
  'Menú': 'Menu',

  // features/shell/top-bar.ts
  'Demo: AFIP simulado': 'Demo: simulated AFIP',
  'Cajas': 'Registers',
  'Caja@@efectivo': 'Cash drawer',

  // features/sync/live-panel-page.ts
  'Cajas en vivo': 'Live registers',
  'Cada caja del grupo y lo que está haciendo. Se actualiza sola.':
    'Each register in the group and what it is doing. It updates on its own.',
  'La sincronización está apagada en esta caja.': 'Sync is off on this register.',
  'Activala en Cajas': 'Turn it on under Registers',

  // features/sync/pair-host.ts
  'Esperando una caja nueva: quedan {0}.': 'Waiting for a new register: {0} left.',
  'Emparejar una caja nueva': 'Pair a new register',
  'Una caja nueva quiere unirse al grupo': 'A new register wants to join the group',
  'Si la permitís, le vas a pasar los datos de la empresa, el entorno de AFIP y lo que sincroniza el grupo: productos, clientes y comprobantes.':
    'If you allow it, it gets the company\'s details, the AFIP environment and what the group syncs: products, clients and invoices.',
  'Rechazar': 'Reject',
  'Permitir': 'Allow',
  'Enviando los datos a la caja nueva…': 'Sending the data to the new register…',
  'Listo: la caja nueva recibió los datos.': 'Done: the new register has the data.',
  'Rechazaste la unión de la caja nueva.': 'You turned the new register down.',
  'El emparejamiento terminó sin que se uniera ninguna caja.': 'The pairing ended and no register joined.',
  'No se pudo emparejar. Probá de nuevo.': 'The pairing failed. Try again.',
  'Este navegador no pudo preparar una conexión directa con la caja nueva. Probá emparejar desde Chrome o Edge.':
    'This browser could not prepare a direct connection to the new register. Try pairing from Chrome or Edge.',
  'No se pudo conectar con la caja nueva. Probá con las dos cajas en la misma red.':
    'The new register could not be reached. Try with both registers on the same network.',

  // features/sync/register-card.ts
  simulada: 'simulated',
  'En línea, conexión directa': 'Online, direct connection',
  'En línea, conexión directa · {0} ms': 'Online, direct connection · {0} ms',
  'En línea, sin conexión directa': 'Online, no direct connection',
  'Sin conexión': 'Offline',
  'Sin conexión · visto por última vez {0}': 'Offline · last seen {0}',
  '{0} (sin punto de venta)': '{0} (no point of sale)',
  'Reloj adelantado': 'Clock ahead',
  'Datos iguales': 'Same data',
  'Datos distintos': 'Different data',
  'Comprobantes en la caja abierta': 'Invoices in the open drawer',
  'Total de la caja abierta': 'Total in the open drawer',
  'Caja sin comprobantes': 'No invoices yet',
  'Último comprobante': 'Last invoice',
  'Todavía no hay': 'None yet',
  'Cambios sin enviar al buzón': 'Changes not sent to the mailbox',
  'Página': 'Page',
  'Visible': 'Visible',
  'En segundo plano': 'In the background',
  'Versión': 'Version',

  // features/sync/sync-page.html
  '1 paquete del buzón no se pudo descifrar con la clave de este grupo.': "1 bundle in the mailbox could not be decrypted with this group's key.",
  '{0} paquetes del buzón no se pudieron descifrar con la clave de este grupo.':
    "{0} bundles in the mailbox could not be decrypted with this group's key.",
  'Puede haber otra caja de este CUIT en un grupo distinto: todas las cajas tienen que usar el mismo código de vinculación.':
    'There may be another register of this CUIT in a different group: all registers have to use the same pairing code.',
  'Las cajas de un mismo negocio comparten productos, clientes y comprobantes. Cada caja sigue funcionando sin internet y factura con su propio punto de venta.':
    'The registers of one business share products, clients and invoices. Each one keeps working without internet and invoices with its own point of sale.',
  'Activar la sincronización': 'Turn on sync',
  'En la demo, la otra caja («Caja 2 (simulada)») funciona dentro de tu navegador: al activar la sincronización vas a ver su producto nuevo, su cliente y sus comprobantes.':
    'In the demo, the other register (“Caja 2 (simulada)”) runs inside your browser: when you turn on sync, you will see its new product, its client and its invoices.',
  'Los cambios viajan cifrados con una clave que solo tienen tus cajas. El servidor guarda los paquetes cifrados y no puede leerlos.':
    'Changes travel encrypted with a key only your registers have. The server stores the encrypted bundles and cannot read them.',
  '¿Otra caja de este negocio ya sincroniza?': 'Does another register of this business already sync?',
  'Crear un grupo nuevo': 'Create a new group',
  'No, esta es la primera caja que sincroniza.': 'No, this is the first register to sync.',
  'Unirse a un grupo': 'Join a group',
  'Sí: vas a necesitar el código de vinculación de esa caja.': 'Yes: you will need that register\'s pairing code.',
  'Está en la otra caja, en esta misma página, con «Mostrar código».':
    'It is on the other register, on this same page, with “Show code”.',
  'Activar sincronización': 'Turn on sync',
  'Activando la sincronización…': 'Turning on sync…',
  'Sincronización': 'Sync',
  'Última sincronización': 'Last sync',
  'Todavía no': 'Not yet',
  'Cambios sin enviar': 'Changes not sent',
  'Huella del grupo': 'Group fingerprint',
  'Otra pestaña de Facturador se encarga de sincronizar y acá ves su estado. «Sincronizar ahora» le pide que sincronice.':
    'Another Facturador tab does the syncing, and you see its state here. “Sync now” asks it to sync.',
  'Se sincroniza sola cada 30 segundos mientras Facturador está abierto y hay internet.':
    'It syncs on its own every 30 seconds while Facturador is open and online.',
  'Sincronizar ahora': 'Sync now',
  'Ver cajas en vivo': 'See live registers',
  'Para sumar otra caja, elegí «Unirse a un grupo» en esa caja e ingresá este código. Quien tenga el código puede leer lo que se sincroniza: pasalo solo a las cajas de tu negocio.':
    'To add another register, choose “Join a group” on it and enter this code. Whoever has the code can read what is synced: share it only with your business\'s registers.',
  'Ocultar código': 'Hide code',
  'Mostrar código': 'Show code',
  'Copiar código': 'Copy code',
  'Cajas del grupo': 'Registers in the group',
  '{0} usan el punto de venta {1}.': '{0} use point of sale {1}.',
  'Cada caja tiene que facturar con su propio punto de venta, o AFIP rechaza los números repetidos. Cambiá el de una de ellas en':
    'Each register has to invoice with its own point of sale, or AFIP rejects the repeated numbers. Change one of them in',
  'Sin punto de venta': 'No point of sale',
  'Repetido': 'Repeated',
  'Todavía no hay cajas para mostrar.': 'No registers to show yet.',
  'Por ahora solo está esta caja. Las otras aparecen acá después de su primera sincronización.':
    'Only this register for now. The others show up here after their first sync.',
  'Una caja de este grupo todavía usa la versión anterior de Facturador, y sus cambios no llegan a esta. Abrí Facturador en las otras cajas para que se actualicen.':
    'A register in this group still uses the previous version of Facturador, and its changes do not reach this one. Open Facturador on the other registers so they update.',
  'Cambios que no se copiaron': 'Changes that were not copied',
  'Llegaron de otras cajas pero no se pudieron copiar en esta. Cada uno se informa una sola vez.':
    'They came from other registers but could not be copied to this one. Each is reported only once.',
  'de {0}: {1}': 'from {0}: {1}',
  'Precios que se reemplazaron': 'Prices that were replaced',
  'Dos cajas cambiaron el mismo precio casi a la vez; quedó el cambio más reciente.':
    'Two registers changed the same price almost at once; the latest change stayed.',
  'Desactivar la sincronización': 'Turn off sync',
  'Para que esta caja deje de sincronizar, o para pasarla a otro grupo, a otro entorno de AFIP o a otro CUIT. Lo que ya llegó de las otras cajas se queda acá.':
    'So that this register stops syncing, or to move it to another group, another AFIP environment or another CUIT. What already came from the other registers stays here.',
  '¿Desactivar la sincronización en esta caja?': 'Turn off sync on this register?',
  'Esta caja deja de enviar y de recibir cambios. Los productos, clientes y comprobantes que llegaron de las otras cajas se quedan en esta caja, y las otras cajas siguen sincronizando entre ellas.':
    'This register stops sending and receiving changes. The products, clients and invoices that came from the other registers stay on this one, and the others keep syncing with each other.',
  'También se borra de este dispositivo la clave del grupo. Para volver a sincronizar vas a tener que crear un grupo nuevo o unirte con el código de vinculación de otra caja del grupo.':
    'The group\'s key is also deleted from this device. To sync again, you will have to create a new group or join with the pairing code of another register in the group.',
  'Desactivando la sincronización…': 'Turning off sync…',

  // features/sync/sync-page.ts
  'Llegó un comprobante con el punto de venta de esta caja, y cada caja factura con el suyo. No se copió: revisá los puntos de venta de las cajas.':
    'An invoice came with this register\'s point of sale, and each register invoices with its own. It was not copied: check the registers\' points of sale.',
  'Esta caja ya tiene otro registro con el mismo código o documento, así que no se copió.':
    'This register already has another record with the same code or ID number, so it was not copied.',
  'Falta un dato del que depende (por ejemplo, la factura que anula una nota de crédito), así que no se copió.':
    'Something it depends on is missing (for example, the invoice a credit note voids), so it was not copied.',
  'Los datos no son válidos en esta caja, así que no se copió.':
    'The data is not valid on this register, so it was not copied.',
  'Llegó con un formato que esta caja no reconoce, así que no se copió.':
    'It came in a format this register does not recognize, so it was not copied.',
  'Es un comprobante que emitió otra caja, y solo esa caja lo puede cambiar. No se copió.':
    'It is an invoice another register issued, and only that register can change it. It was not copied.',
  'No lo firmó esa caja, así que no se copió. Puede venir de otro dispositivo que tiene el código de este grupo.':
    'That register did not sign it, so it was not copied. It may come from another device that has this group\'s code.',
  'Se editó el precio en dos cajas a la vez y quedó el cambio más reciente.':
    'The price was edited on two registers at once, and the latest change stayed.',
  'Se editó el precio en dos cajas a la vez: quedó {0} ({1}) y se descartó {2} ({3}) en «{4}».':
    'The price was edited on two registers at once: {0} ({1}) stayed and {2} ({3}) was dropped, for “{4}”.',
  'Hay 1 cambio de esta caja que todavía no se envió: las otras cajas no lo van a recibir.':
    '1 change from this register has not been sent yet: the other registers will not get it.',
  'Hay {0} cambios de esta caja que todavía no se enviaron: las otras cajas no los van a recibir.':
    '{0} changes from this register have not been sent yet: the other registers will not get them.',
  'Elegí si esta caja crea un grupo nuevo o se une a uno.':
    'Choose whether this register creates a new group or joins one.',
  'Cambio a nombre': 'Change sent as if',
  'No se pudo activar la sincronización. Probá de nuevo.': 'Sync could not be turned on. Try again.',
  'No se pudo desactivar la sincronización. Probá de nuevo.': 'Sync could not be turned off. Try again.',
  'No se pudo leer el código. Recargá la página y probá de nuevo.':
    'The code could not be read. Reload the page and try again.',
  'Código copiado. Pegalo en la otra caja.': 'Code copied. Paste it on the other register.',
  'No se pudo copiar. Seleccioná el código y copialo a mano.':
    'It could not be copied. Select the code and copy it by hand.',
  'Apagada': 'Off',
  'Activa': 'On',
  'Sincronizando…': 'Syncing…',
  'Con problemas': 'Has problems',
  'Producto': 'Product',
  'Datos de la caja': 'Register details',
  'No se pudo copiar en esta caja.': 'It could not be copied to this register.',
  'La sincronización quedó desactivada en esta caja.': 'Sync is now off on this register.',
  '{0} y {1}': '{0} and {1}',
  Cambio: 'Change',
  'otra caja': 'another register',

  // features/sync/waiting-text.ts
  'Esta caja espera su certificado para sincronizar.': 'This register is waiting for its certificate to sync.',
  'Esta caja espera su punto de venta para sincronizar.': 'This register is waiting for its point of sale to sync.',

  // sync/live/live-service.ts
  'El reloj de esta caja parece desfasado: revisá la fecha y la hora.':
    'This register\'s clock seems to be off: check the date and time.',

  // sync/live/pairing-service.ts
  'El nombre de la caja puede tener hasta {0} caracteres.': 'The register\'s name can have up to {0} characters.',
  'Caja {0}': 'Register {0}',
  'Para emparejar una caja nueva, esta caja tiene que estar sincronizando.':
    'To pair a new register, this register has to be syncing.',
  'Esta caja ya tiene una empresa o la sincronización activada, así que no puede unirse a un grupo.':
    'This register already has a company or has sync on, so it cannot join a group.',
  'Cambiaste de espacio de trabajo mientras esta caja se unía al grupo. Volvé a intentarlo.':
    'You changed workspace while this register was joining the group. Try again.',

  // sync/sync-crypto.ts
  'No se pudo descifrar el paquete: la clave del grupo no coincide o los datos están dañados.':
    'The bundle could not be decrypted: the group\'s key does not match or the data is damaged.',
  'No se pudo abrir el mensaje cifrado: la clave no coincide o los datos están dañados.':
    'The encrypted message could not be opened: the key does not match or the data is damaged.',
  'El código de vinculación está incompleto o tiene de más. Copialo de nuevo desde la otra caja.':
    'The pairing code is incomplete or too long. Copy it again from the other register.',
  'El código de vinculación tiene un error de tipeo (no coincide la verificación). Revisalo y probá de nuevo.':
    'The pairing code has a typo (its check does not match). Look it over and try again.',
  'El código de vinculación no es válido. Revisá que esté completo y copiado tal cual.':
    'The pairing code is not valid. Check that it is complete and copied exactly.',

  // sync/sync-service.ts
  'Este dispositivo no tiene la clave con la que esta caja firma sus cambios. Usá «{0}» y activala de nuevo.':
    'This device does not have the key this register signs its changes with. Use “{0}” and turn it on again.',
  'Este dispositivo no tiene la clave del grupo de cajas, así que no puede leer ni enviar cambios.':
    'This device does not have the group\'s key, so it cannot read or send changes.',
  'La sincronización está en pausa: el entorno o el CUIT de la empresa cambió desde que la activaste. Para seguir sincronizando con este grupo, volvé a {0} con el CUIT {1}. Para sincronizar con el entorno o el CUIT nuevos, usá «{2}» y activala de nuevo.':
    'Sync is paused: the company\'s environment or CUIT changed since you turned it on. To keep syncing with this group, go back to {0} with CUIT {1}. To sync with the new environment or CUIT, use “{2}” and turn it on again.',
  'Completá los datos de la empresa en Configuración antes de sincronizar las cajas.':
    'Complete the company\'s details in Settings before syncing the registers.',
  'La sincronización ya está activada en esta caja.': 'Sync is already on for this register.',
  'No se pudo sincronizar. Se vuelve a intentar sola en unos segundos; si sigue pasando, recargá la página.':
    'Sync failed. It tries again on its own in a few seconds; if it keeps happening, reload the page.',
  'La empresa de este espacio de trabajo está en modo demo. Elegí Homologación o Producción en Configuración para sincronizar las cajas.':
    'This workspace\'s company is in demo mode. Choose Testing or Production in Settings to sync the registers.',
  'La sincronización está en pausa: la empresa de este espacio de trabajo está en modo demo. Elegí Homologación o Producción en Configuración para seguir sincronizando.':
    'Sync is paused: this workspace\'s company is in demo mode. Choose Testing or Production in Settings to keep syncing.',
  'Cambiaste de espacio de trabajo mientras se activaba la sincronización. Volvé a intentarlo.':
    'You changed workspace while sync was being turned on. Try again.',
  'Cambiaste de espacio de trabajo mientras se desactivaba la sincronización. Volvé a intentarlo.':
    'You changed workspace while sync was being turned off. Try again.',
  'Desactivar sincronización en esta caja': 'Turn off sync on this register',

  // sync/transport-error.ts
  'El servidor de sincronización respondió con el error {0}.': 'The sync server answered with error {0}.',
  'Faltan cambios de más de 180 días: abrí otra caja del grupo para completar la sincronización.':
    'Changes older than 180 days are missing: open another register of the group to complete the sync.',
  'Para sincronizar las cajas hace falta el certificado de este espacio de trabajo. Completá el asistente en Configuración.':
    'Syncing the registers needs this workspace\'s certificate. Complete the wizard in Settings.',
  'No se pudo firmar el pedido con la clave de este dispositivo. Recargá la página; si sigue pasando, revisá el certificado en Configuración.':
    'The request could not be signed with this device\'s key. Reload the page; if it keeps happening, check the certificate in Settings.',
  'No se pudo conectar con el servidor de sincronización. Revisá la conexión a internet y probá de nuevo.':
    'The sync server could not be reached. Check the internet connection and try again.',
  'El servidor de sincronización tardó demasiado en responder. Se vuelve a intentar en unos segundos.':
    'The sync server took too long to answer. It is tried again in a few seconds.',
  'Un cambio de esta caja es demasiado grande para el servidor de sincronización, así que no se pudo enviar.':
    'A change on this register is too large for the sync server, so it could not be sent.',
  'El servidor de sincronización respondió que no encontró lo pedido (error 404).':
    'The sync server could not find what was asked for (error 404).',
  'No hay un emparejamiento abierto con este código de vinculación.': 'No pairing is open with this pairing code.',
  'El emparejamiento está en uso en otra caja o ya no admite más mensajes. Probá emparejar de nuevo en unos minutos.':
    'The pairing is in use on another register or takes no more messages. Try pairing again in a few minutes.',
  'El servidor de sincronización recibió demasiados pedidos seguidos. La sincronización se vuelve a intentar sola.':
    'The sync server got too many requests in a row. Sync tries again on its own.',
  'La respuesta del servidor de sincronización no tiene el formato esperado.':
    'The sync server\'s response is not in the expected format.',
} as const satisfies Readonly<Record<string, string>>;
