// Orders import service - uses draftOrderCreate + draftOrderComplete
// Note: Shopify does not allow setting custom order dates/numbers via API.
// Historical orders are created as completed draft orders.

function buildHeaderIndex(headers) {
  const idx = new Map();
  for (let i = 0; i < headers.length; i++) {
    const key = String(headers[i] ?? "").trim();
    if (!key) continue;
    if (!idx.has(key)) idx.set(key, i);
  }
  return idx;
}

function getCol(headerIndex, row, name) {
  const i = headerIndex.get(name);
  return typeof i === "number" ? String(row[i] ?? "").trim() : "";
}

function parseIntSafe(v, fallback = 0) {
  const n = Number.parseInt(String(v ?? "").trim(), 10);
  return Number.isFinite(n) ? n : fallback;
}

function parseMoneySafe(v) {
  const raw = String(v ?? "").trim();
  if (!raw) return null;
  // Shopify export sometimes contains currency symbols; strip non-numeric except dot/minus
  const cleaned = raw.replace(/[^0-9.-]/g, "");
  const n = Number.parseFloat(cleaned);
  if (!Number.isFinite(n)) return null;
  // Keep as string to avoid float issues in GraphQL money inputs
  return n.toFixed(2);
}

function parseBoolLike(v) {
  const s = String(v ?? "").trim().toLowerCase();
  if (!s) return null;
  if (["true", "yes", "y", "1"].includes(s)) return true;
  if (["false", "no", "n", "0"].includes(s)) return false;
  return null;
}

function splitName(fullName) {
  const raw = String(fullName ?? "").trim();
  if (!raw) return { firstName: null, lastName: null };
  const parts = raw.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return { firstName: parts[0], lastName: null };
  return { firstName: parts[0], lastName: parts.slice(1).join(" ") };
}

// Delay helper to avoid API rate limiting
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeDateTimeToISO(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

async function resolveVariantIdBySku(admin, sku) {
  const cleaned = String(sku ?? "").trim();
  if (!cleaned) return null;
  try {
    const resp = await admin.graphql(
      `#graphql
      query variantBySku($query: String!) {
        productVariants(first: 1, query: $query) {
          edges {
            node { id }
          }
        }
      }`,
      { variables: { query: `sku:${cleaned}` } }
    );
    const json = await resp.json();
    return json.data?.productVariants?.edges?.[0]?.node?.id || null;
  } catch {
    return null;
  }
}

async function setOrderMetafields(admin, ownerId, metafields) {
  if (!ownerId) return;
  const clean = (metafields || [])
    .filter(Boolean)
    .map((m) => ({
      ownerId,
      namespace: m.namespace,
      key: m.key,
      type: m.type,
      value: m.value == null ? null : String(m.value),
    }))
    .filter((m) => m.namespace && m.key && m.type && m.value != null && m.value !== "");
  if (!clean.length) return;

  const resp = await admin.graphql(
    `#graphql
      mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          metafields { id namespace key }
          userErrors { field message }
        }
      }`,
    {
      variables: {
        metafields: clean,
      },
    }
  );
  const json = await resp.json();
  const errs = json.data?.metafieldsSet?.userErrors || [];
  if (errs.length) {
    throw new Error(errs.map((e) => e.message).join(", "));
  }
}

function buildMigrationNote(meta) {
  const parts = [];
  if (meta.name) parts.push(`Original Order Name: ${meta.name}`);
  if (meta.id) parts.push(`Original Order ID: ${meta.id}`);
  if (meta.createdAt) parts.push(`Original Created At: ${meta.createdAt}`);
  if (meta.financialStatus) parts.push(`Original Financial Status: ${meta.financialStatus}`);
  if (meta.paidAt) parts.push(`Original Paid At: ${meta.paidAt}`);
  if (meta.fulfillmentStatus) parts.push(`Original Fulfillment Status: ${meta.fulfillmentStatus}`);
  if (meta.fulfilledAt) parts.push(`Original Fulfilled At: ${meta.fulfilledAt}`);
  if (meta.cancelledAt) parts.push(`Original Cancelled At: ${meta.cancelledAt}`);
  if (meta.paymentMethod) parts.push(`Original Payment Method: ${meta.paymentMethod}`);
  if (meta.paymentReference) parts.push(`Original Payment Reference: ${meta.paymentReference}`);
  if (meta.source) parts.push(`Original Source: ${meta.source}`);
  if (meta.riskLevel) parts.push(`Original Risk Level: ${meta.riskLevel}`);
  return parts.join("\n");
}

function mapShopifyExportRowsToOrders({ admin, rows, headers }) {
  const headerIndex = buildHeaderIndex(headers);
  const dataRows = rows.slice(1);
  const orders = new Map();

  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i];
    const rowNumber = i + 2; // include header row

    const orderId = getCol(headerIndex, row, "Id");
    const orderName = getCol(headerIndex, row, "Name");
    const key = orderId || orderName || `row:${rowNumber}`;

    const email = getCol(headerIndex, row, "Email");
    const lineTitle = getCol(headerIndex, row, "Lineitem name");
    const lineQty = parseIntSafe(getCol(headerIndex, row, "Lineitem quantity"), 1);
    const linePrice = parseMoneySafe(getCol(headerIndex, row, "Lineitem price"));
    const lineSku = getCol(headerIndex, row, "Lineitem sku");
    const lineTaxable = parseBoolLike(getCol(headerIndex, row, "Lineitem taxable"));
    const lineRequiresShipping = parseBoolLike(getCol(headerIndex, row, "Lineitem requires shipping"));

    if (!email || !lineTitle || !linePrice) {
      const err = `Row ${rowNumber}: Missing required fields (Email, Lineitem name, or Lineitem price).`;
      const existing = orders.get(key);
      if (existing) existing.errors.push(err);
      else {
        orders.set(key, {
          key,
          firstRowNumber: rowNumber,
          errors: [err],
          email: email || "",
          meta: { id: orderId, name: orderName },
          tags: [],
          note: "",
          shippingAddress: null,
          billingAddress: null,
          shippingLine: null,
          appliedDiscount: null,
          currencyCode: null,
          lineItems: [],
        });
      }
      continue;
    }

    if (!orders.has(key)) {
      const tagsRaw = getCol(headerIndex, row, "Tags");
      const tags = tagsRaw ? tagsRaw.split(",").map((t) => t.trim()).filter(Boolean) : [];

      const shippingName = getCol(headerIndex, row, "Shipping Name");
      const shippingAddress1 = getCol(headerIndex, row, "Shipping Address1") || getCol(headerIndex, row, "Shipping Street");
      const shippingAddress2 = getCol(headerIndex, row, "Shipping Address2");
      const shippingCity = getCol(headerIndex, row, "Shipping City");
      const shippingZip = getCol(headerIndex, row, "Shipping Zip");
      const shippingProvince = getCol(headerIndex, row, "Shipping Province");
      const shippingProvinceName = getCol(headerIndex, row, "Shipping Province Name");
      const shippingCountry = getCol(headerIndex, row, "Shipping Country");
      const shippingPhone = getCol(headerIndex, row, "Billing Phone"); // export has billing phone; better than nothing
      const shippingCompany = getCol(headerIndex, row, "Shipping Company");

      const billingName = getCol(headerIndex, row, "Billing Name");
      const billingAddress1 = getCol(headerIndex, row, "Billing Address1") || getCol(headerIndex, row, "Billing Street");
      const billingAddress2 = getCol(headerIndex, row, "Billing Address2");
      const billingCity = getCol(headerIndex, row, "Billing City");
      const billingZip = getCol(headerIndex, row, "Billing Zip");
      const billingProvince = getCol(headerIndex, row, "Billing Province");
      const billingProvinceName = getCol(headerIndex, row, "Billing Province Name");
      const billingCountry = getCol(headerIndex, row, "Billing Country");
      const billingPhone = getCol(headerIndex, row, "Billing Phone");
      const billingCompany = getCol(headerIndex, row, "Billing Company");

      const discountCode = getCol(headerIndex, row, "Discount Code");
      const discountAmount = parseMoneySafe(getCol(headerIndex, row, "Discount Amount"));

      const shippingMethod = getCol(headerIndex, row, "Shipping Method");
      const shippingAmount = parseMoneySafe(getCol(headerIndex, row, "Shipping"));

      const currency = getCol(headerIndex, row, "Currency");

      const meta = {
        id: orderId,
        name: orderName,
        createdAt: getCol(headerIndex, row, "Created at"),
        financialStatus: getCol(headerIndex, row, "Financial Status"),
        paidAt: getCol(headerIndex, row, "Paid at"),
        fulfillmentStatus: getCol(headerIndex, row, "Fulfillment Status"),
        fulfilledAt: getCol(headerIndex, row, "Fulfilled at"),
        cancelledAt: getCol(headerIndex, row, "Cancelled at"),
        paymentMethod: getCol(headerIndex, row, "Payment Method"),
        paymentReference: getCol(headerIndex, row, "Payment Reference"),
        source: getCol(headerIndex, row, "Source"),
        riskLevel: getCol(headerIndex, row, "Risk Level"),
      };

      const notes = getCol(headerIndex, row, "Notes");
      const note = [notes, buildMigrationNote(meta)].filter(Boolean).join("\n\n");

      const ship = splitName(shippingName);
      const shippingAddress =
        shippingAddress1 || shippingCity || shippingZip
          ? {
              firstName: ship.firstName,
              lastName: ship.lastName,
              address1: shippingAddress1 || null,
              address2: shippingAddress2 || null,
              city: shippingCity || null,
              province: shippingProvinceName || shippingProvince || null,
              country: shippingCountry || null,
              zip: shippingZip || null,
              phone: shippingPhone || null,
              company: shippingCompany || null,
            }
          : null;

      const bill = splitName(billingName);
      const billingAddress =
        billingAddress1 || billingCity || billingZip
          ? {
              firstName: bill.firstName,
              lastName: bill.lastName,
              address1: billingAddress1 || null,
              address2: billingAddress2 || null,
              city: billingCity || null,
              province: billingProvinceName || billingProvince || null,
              country: billingCountry || null,
              zip: billingZip || null,
              phone: billingPhone || null,
              company: billingCompany || null,
            }
          : null;

      const appliedDiscount =
        discountAmount && Number(discountAmount) > 0
          ? {
              title: discountCode || "Discount",
              value: discountAmount,
              valueType: "FIXED_AMOUNT",
            }
          : null;

      const shippingLine =
        shippingAmount && Number(shippingAmount) > 0
          ? {
              title: shippingMethod || "Shipping",
              price: shippingAmount,
            }
          : null;

      orders.set(key, {
        key,
        firstRowNumber: rowNumber,
        errors: [],
        email,
        meta,
        tags,
        note: note || "Imported from Shopify export CSV",
        shippingAddress,
        billingAddress,
        appliedDiscount,
        shippingLine,
        currencyCode: currency || null,
        lineItems: [],
      });
    }

    const order = orders.get(key);
    order.lineItems.push({
      rowNumber,
      title: lineTitle,
      sku: lineSku || null,
      quantity: lineQty > 0 ? lineQty : 1,
      price: linePrice,
      taxable: lineTaxable,
      requiresShipping: lineRequiresShipping,
    });
  }

  return { orders: Array.from(orders.values()) };
}

export async function importOrders({ admin, rows, headers }) {
  let imported = 0;
  let failed = 0;
  const errors = [];

  const headerIndex = buildHeaderIndex(headers);
  const isShopifyExport = headerIndex.has("Lineitem name") && headerIndex.has("Lineitem price");
  const isTemplate = headerIndex.has("Line Item Name") && headerIndex.has("Line Item Price");

  if (isShopifyExport) {
    const { orders } = mapShopifyExportRowsToOrders({ admin, rows, headers });

    for (let i = 0; i < orders.length; i++) {
      const o = orders[i];
      if (!o.email) {
        failed++;
        errors.push(`Order starting row ${o.firstRowNumber}: Missing Email, skipped.`);
        continue;
      }
      if (!o.lineItems.length) {
        failed++;
        errors.push(`Order ${o.meta?.name || o.key} (row ${o.firstRowNumber}): No line items found, skipped.`);
        continue;
      }
      if (o.errors?.length) {
        failed++;
        errors.push(`Order ${o.meta?.name || o.key} (row ${o.firstRowNumber}): ${o.errors.join(" | ")}`);
        continue;
      }

      const lineItemsInput = [];
      for (const li of o.lineItems) {
        const variantId = li.sku ? await resolveVariantIdBySku(admin, li.sku) : null;
        const item = {
          quantity: li.quantity,
        };
        if (variantId) item.variantId = variantId;
        if (!variantId) item.title = li.title;
        if (li.sku) item.sku = li.sku;
        if (li.price) item.originalUnitPrice = li.price;
        if (typeof li.taxable === "boolean") item.taxable = li.taxable;
        if (typeof li.requiresShipping === "boolean") item.requiresShipping = li.requiresShipping;
        lineItemsInput.push(item);
      }

      const draftOrderInput = {
        email: o.email,
        lineItems: lineItemsInput,
        tags: (o.tags?.length ? o.tags : ["migrated"]).map((t) => String(t).trim()).filter(Boolean),
        note: o.note || "Imported from migration app",
        shippingAddress: o.shippingAddress || null,
        billingAddress: o.billingAddress || null,
        appliedDiscount: o.appliedDiscount || null,
        shippingLine: o.shippingLine || null,
        ...(o.currencyCode ? { currencyCode: o.currencyCode } : {}),
      };

      const financialStatus = String(o.meta?.financialStatus || "").toLowerCase();
      const paymentPending = !["paid", "partially_paid"].includes(financialStatus);

      try {
        const createResponse = await admin.graphql(
          `#graphql
            mutation draftOrderCreate($input: DraftOrderInput!) {
              draftOrderCreate(input: $input) {
                draftOrder { id }
                userErrors { field message }
              }
            }`,
          { variables: { input: draftOrderInput } }
        );
        const createJson = await createResponse.json();
        const createErrors = createJson.data?.draftOrderCreate?.userErrors || [];
        if (createErrors.length > 0) {
          failed++;
          errors.push(
            `Order ${o.meta?.name || o.key} (row ${o.firstRowNumber}): ${createErrors
              .map((e) => e.message)
              .join(", ")}`
          );
          continue;
        }

        const draftOrderId = createJson.data?.draftOrderCreate?.draftOrder?.id;
        await delay(200);

        const completeResponse = await admin.graphql(
          `#graphql
            mutation draftOrderComplete($id: ID!, $paymentPending: Boolean) {
              draftOrderComplete(id: $id, paymentPending: $paymentPending) {
                draftOrder { order { id } }
                userErrors { field message }
              }
            }`,
          { variables: { id: draftOrderId, paymentPending } }
        );
        const completeJson = await completeResponse.json();
        const completeErrors = completeJson.data?.draftOrderComplete?.userErrors || [];
        if (completeErrors.length > 0) {
          failed++;
          errors.push(
            `Order ${o.meta?.name || o.key} (row ${o.firstRowNumber}) - complete: ${completeErrors
              .map((e) => e.message)
              .join(", ")}`
          );
        } else {
        const orderId = completeJson.data?.draftOrderComplete?.draftOrder?.order?.id;
        const originalCreatedAtIso = normalizeDateTimeToISO(o.meta?.createdAt);
        if (orderId && o.meta?.createdAt) {
          try {
            await setOrderMetafields(admin, orderId, [
              {
                namespace: "migration",
                key: "original_created_at",
                type: originalCreatedAtIso ? "date_time" : "single_line_text_field",
                value: originalCreatedAtIso || String(o.meta.createdAt),
              },
              {
                namespace: "migration",
                key: "original_order_id",
                type: "single_line_text_field",
                value: o.meta?.id ? String(o.meta.id) : null,
              },
              {
                namespace: "migration",
                key: "original_order_name",
                type: "single_line_text_field",
                value: o.meta?.name ? String(o.meta.name) : null,
              },
            ]);
          } catch (e) {
            // Do not fail the whole order if metafield write fails; report it.
            errors.push(
              `Order ${o.meta?.name || o.key} (row ${o.firstRowNumber}) - metafield: ${e.message}`
            );
          }
        }
          imported++;
        }
      } catch (err) {
        failed++;
        errors.push(`Order ${o.meta?.name || o.key} (row ${o.firstRowNumber}): ${err.message}`);
      }

      if (i < orders.length - 1) await delay(350);
    }
  } else if (isTemplate) {
    const dataRows = rows.slice(1);
    for (let i = 0; i < dataRows.length; i++) {
      const row = dataRows[i];
      const rowNumber = i + 2;
      const email = getCol(headerIndex, row, "Email");
      const lineItemName = getCol(headerIndex, row, "Line Item Name");
      const lineItemPrice = getCol(headerIndex, row, "Line Item Price");

      if (!email || !lineItemName || !lineItemPrice) {
        failed++;
        errors.push(
          `Row ${rowNumber}: Missing required fields (Email, Line Item Name, or Line Item Price), skipped.`
        );
        continue;
      }

      const lineItemQty = parseIntSafe(getCol(headerIndex, row, "Line Item Quantity") || "1", 1);
      const lineItemSku = getCol(headerIndex, row, "Line Item SKU");
      const shippingName = getCol(headerIndex, row, "Shipping Name");
      const shippingAddr1 = getCol(headerIndex, row, "Shipping Address1");
      const shippingCity = getCol(headerIndex, row, "Shipping City");
      const shippingProvince = getCol(headerIndex, row, "Shipping Province Code");
      const shippingCountry = getCol(headerIndex, row, "Shipping Country Code");
      const shippingZip = getCol(headerIndex, row, "Shipping Zip");
      const tags = getCol(headerIndex, row, "Tags");
      const note = getCol(headerIndex, row, "Note");

      const ship = splitName(shippingName);
      const variantId = lineItemSku ? await resolveVariantIdBySku(admin, lineItemSku) : null;
      const li = {
        quantity: lineItemQty,
        originalUnitPrice: parseMoneySafe(lineItemPrice) || String(lineItemPrice).trim(),
      };
      if (variantId) li.variantId = variantId;
      if (!variantId) li.title = lineItemName;
      if (lineItemSku) li.sku = lineItemSku;

      const draftOrderInput = {
        email,
        lineItems: [li],
        tags: tags ? tags.split(",").map((t) => t.trim()).filter(Boolean) : ["migrated"],
        note: note || "Imported from migration app",
        shippingAddress: shippingAddr1
          ? {
              firstName: ship.firstName,
              lastName: ship.lastName,
              address1: shippingAddr1,
              city: shippingCity || null,
              provinceCode: shippingProvince || null,
              countryCode: shippingCountry || "US",
              zip: shippingZip || null,
            }
          : null,
      };

      try {
        const createResponse = await admin.graphql(
          `#graphql
            mutation draftOrderCreate($input: DraftOrderInput!) {
              draftOrderCreate(input: $input) {
                draftOrder { id }
                userErrors { field message }
              }
            }`,
          { variables: { input: draftOrderInput } }
        );
        const createJson = await createResponse.json();
        const createErrors = createJson.data?.draftOrderCreate?.userErrors || [];
        if (createErrors.length > 0) {
          failed++;
          errors.push(`Row ${rowNumber} (${email}): ${createErrors.map((e) => e.message).join(", ")}`);
          continue;
        }

        const draftOrderId = createJson.data?.draftOrderCreate?.draftOrder?.id;
        await delay(200);

        const completeResponse = await admin.graphql(
          `#graphql
            mutation draftOrderComplete($id: ID!, $paymentPending: Boolean) {
              draftOrderComplete(id: $id, paymentPending: $paymentPending) {
                draftOrder { order { id } }
                userErrors { field message }
              }
            }`,
          { variables: { id: draftOrderId, paymentPending: false } }
        );
        const completeJson = await completeResponse.json();
        const completeErrors = completeJson.data?.draftOrderComplete?.userErrors || [];
        if (completeErrors.length > 0) {
          failed++;
          errors.push(
            `Row ${rowNumber} (${email}) - complete: ${completeErrors.map((e) => e.message).join(", ")}`
          );
        } else {
          // Template flow doesn't have "Created at"; if user adds it, preserve it.
          const createdAtRaw = getCol(headerIndex, row, "Created at");
          const orderId = completeJson.data?.draftOrderComplete?.draftOrder?.order?.id;
          const createdAtIso = normalizeDateTimeToISO(createdAtRaw);
          const originalIdRaw = getCol(headerIndex, row, "Id");
          const originalNameRaw = getCol(headerIndex, row, "Name");
          if (orderId && (createdAtRaw || originalIdRaw || originalNameRaw)) {
            try {
              await setOrderMetafields(admin, orderId, [
                ...(createdAtRaw
                  ? [
                      {
                        namespace: "migration",
                        key: "original_created_at",
                        type: createdAtIso ? "date_time" : "single_line_text_field",
                        value: createdAtIso || createdAtRaw,
                      },
                    ]
                  : []),
                ...(originalIdRaw
                  ? [
                      {
                        namespace: "migration",
                        key: "original_order_id",
                        type: "single_line_text_field",
                        value: originalIdRaw,
                      },
                    ]
                  : []),
                ...(originalNameRaw
                  ? [
                      {
                        namespace: "migration",
                        key: "original_order_name",
                        type: "single_line_text_field",
                        value: originalNameRaw,
                      },
                    ]
                  : []),
              ]);
            } catch (e) {
              errors.push(`Row ${rowNumber} (${email}) - metafield: ${e.message}`);
            }
          }
          imported++;
        }
      } catch (err) {
        failed++;
        errors.push(`Row ${rowNumber} (${email}): ${err.message}`);
      }

      if (i < dataRows.length - 1) await delay(300);
    }
  } else {
    throw new Error(
      'Unsupported Orders CSV headers. Expected either template ("Line Item Name") or Shopify export ("Lineitem name").'
    );
  }

  return { imported, failed, errors };
}
