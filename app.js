// ==========================================================
// Los datos de pedidos (productos, cliente, envío) vienen del
// worker (/api/orders → Shopify). El estado de flujo interno
// (pendiente/bodega/armando/enviado/problema, notas, historial)
// no existe en Shopify, así que se guarda en localStorage y se
// combina con lo que llega de Shopify en cada carga.
// ==========================================================

const STATUS_STORAGE_KEY = "casona_deco_order_status_v1";

const PLACEHOLDER_IMAGE =
  "data:image/svg+xml;charset=UTF-8," +
  encodeURIComponent(`
    <svg xmlns="http://www.w3.org/2000/svg" width="200" height="200">
      <rect width="200" height="200" fill="#eee9e2"/>
      <path d="M60 130 L90 95 L115 120 L135 90 L150 130 Z" fill="#c9c2b6"/>
      <circle cx="75" cy="75" r="12" fill="#c9c2b6"/>
    </svg>
  `);

let orders = [];
let lastUpdated = null;
let selectedOrderId = null;

let activeZone = "todos";
let activeStatus = "todos";
let searchTerm = "";

const ordersGrid = document.getElementById("orders-grid");
const emptyState = document.getElementById("empty-state");
const loadingState = document.getElementById("loading-state");
const errorState = document.getElementById("error-state");
const errorMessageEl = document.getElementById("error-message");
const retryLoadButton = document.getElementById("retry-load");

const statPendiente = document.getElementById("stat-pendiente");
const statBodega = document.getElementById("stat-bodega");
const statArmando = document.getElementById("stat-armando");
const statEnviado = document.getElementById("stat-enviado");

const searchOrder = document.getElementById("search-order");

const modal = document.getElementById("order-modal");
const closeModalButton = document.getElementById("close-modal");
const closeModalXButton = document.getElementById("close-modal-x");

const modalOrderNumber = document.getElementById("modal-order-number");
const modalZone = document.getElementById("modal-zone");
const modalOrderDate = document.getElementById("modal-order-date");

const progressSteps = document.getElementById("progress-steps");
const modalProductCount = document.getElementById("modal-product-count");
const modalProducts = document.getElementById("modal-products");

const orderNotesInput = document.getElementById("order-notes-input");
const saveNotesButton = document.getElementById("save-notes");

const historyList = document.getElementById("history-list");

const problemButton = document.getElementById("problem-button");
const nextStatusButton = document.getElementById("next-status-button");
const undoButton = document.getElementById("undo-button");

const refreshOrdersButton = document.getElementById("refresh-orders");
const lastUpdatedLabel = document.getElementById("last-updated");

const toast = document.getElementById("toast");
const toastMessage = document.getElementById("toast-message");

const imageViewer = document.getElementById("image-viewer");
const imageViewerImg = document.getElementById("image-viewer-img");
const closeImageViewerButton = document.getElementById("close-image-viewer");

// ==========================================================
// CARGA DE PEDIDOS DESDE SHOPIFY (vía el worker)
// ==========================================================

async function fetchOrders() {
  showLoading();

  try {
    const response = await fetch("/api/orders");
    const data = await response.json();

    if (!response.ok || !data.success) {
      throw new Error(
        data.error || `El servidor respondió HTTP ${response.status}.`
      );
    }

    const localStatus = loadLocalStatus();

    orders = data.orders.map(order =>
      mergeOrder(order, localStatus)
    );

    lastUpdated = new Date();
    updateLastUpdatedLabel();

    hideLoadingAndError();
    render();
  } catch (error) {
    console.error("Error cargando pedidos:", error);

    showError(
      error.message ||
        "No se pudo conectar con el servidor. Intenta de nuevo."
    );
  }
}

function mergeOrder(shopifyOrder, localStatusMap) {
  const saved = localStatusMap[shopifyOrder.id];
  const date = formatDateTime(shopifyOrder.createdAt);

  const history = [
    {
      text: "Pedido recibido",
      time: date
    },
    ...(saved?.history || [])
  ];

  return {
    id: shopifyOrder.id,
    number: shopifyOrder.number,
    zone: deriveZone(shopifyOrder.shipping),
    date,
    status:
      saved?.status ||
      deriveDefaultStatus(shopifyOrder.fulfillmentStatus),
    previousStatus: saved?.previousStatus,
    shipping: buildShippingLabel(shopifyOrder),
    notes: saved?.notes || "",
    history,
    products: shopifyOrder.products.map(product => ({
      name: product.name,
      quantity: product.quantity,
      variant: product.variant,
      image: product.image || PLACEHOLDER_IMAGE
    }))
  };
}

// Shopify no tiene "zona de despacho": la aproximamos desde la región
// de la dirección de envío. Región Metropolitana → Santiago, el resto
// → Regiones. Ajusta esta regla si tu operación separa zonas distinto.
function deriveZone(shipping) {
  const code = (shipping.provinceCode || "").toUpperCase();
  const province = (shipping.province || "").toLowerCase();

  if (code === "RM" || province.includes("metropolitana")) {
    return "santiago";
  }

  return "regiones";
}

// Un pedido que Shopify ya marca como cumplido entra directo como
// "enviado" en el flujo interno, para no mostrarlo como pendiente.
function deriveDefaultStatus(fulfillmentStatus) {
  return fulfillmentStatus === "FULFILLED"
    ? "enviado"
    : "pendiente";
}

function buildShippingLabel(order) {
  const methods = order.shipping.methods.filter(Boolean);

  if (methods.length > 0) {
    return methods[0];
  }

  if (order.shipping.city) {
    return `Envío a ${order.shipping.city}`;
  }

  return "Método de envío no especificado";
}

function loadLocalStatus() {
  try {
    return JSON.parse(localStorage.getItem(STATUS_STORAGE_KEY)) || {};
  } catch {
    return {};
  }
}

// Guarda solo el pedido que el usuario realmente modificó. Si acá se
// reescribiera el mapa completo a partir de `orders` en cada guardado,
// pedidos nunca tocados quedarían "congelados" con su estado por
// defecto y dejarían de reflejar cambios futuros de fulfillmentStatus
// en Shopify.
function persistOrderStatus(order) {
  const map = loadLocalStatus();

  // Si tras deshacer el pedido quedó sin ningún cambio propio, se borra
  // su entrada para que vuelva a seguir el estado de Shopify.
  const hasOverrides =
    order.history.length > 1 ||
    order.notes ||
    order.previousStatus;

  if (hasOverrides) {
    map[order.id] = {
      status: order.status,
      notes: order.notes,
      previousStatus: order.previousStatus,
      // El primer elemento ("Pedido recibido") se reconstruye a partir
      // de la fecha del pedido en cada carga, no hace falta guardarlo.
      history: order.history.slice(1)
    };
  } else {
    delete map[order.id];
  }

  localStorage.setItem(STATUS_STORAGE_KEY, JSON.stringify(map));
}

// ==========================================================
// ESTADOS DE CARGA / ERROR
// ==========================================================

function showLoading() {
  ordersGrid.classList.add("hidden");
  emptyState.classList.add("hidden");
  errorState.classList.add("hidden");
  loadingState.classList.remove("hidden");
}

function showError(message) {
  loadingState.classList.add("hidden");
  ordersGrid.classList.add("hidden");
  emptyState.classList.add("hidden");

  errorMessageEl.textContent = message;
  errorState.classList.remove("hidden");
}

function hideLoadingAndError() {
  loadingState.classList.add("hidden");
  errorState.classList.add("hidden");
  ordersGrid.classList.remove("hidden");
}

function updateLastUpdatedLabel() {
  if (!lastUpdatedLabel || !lastUpdated) return;

  lastUpdatedLabel.textContent =
    `Actualizado ${formatDateTime(lastUpdated)}`;
}

// ==========================================================
// RENDER
// ==========================================================

function render() {
  renderStats();
  renderOrders();
}

function renderStats() {
  statPendiente.textContent = orders.filter(
    order => order.status === "pendiente"
  ).length;

  statBodega.textContent = orders.filter(
    order => order.status === "bodega"
  ).length;

  statArmando.textContent = orders.filter(
    order => order.status === "armando"
  ).length;

  statEnviado.textContent = orders.filter(
    order => order.status === "enviado"
  ).length;
}

function renderOrders() {
  const filteredOrders = orders.filter(order => {
    const matchesZone =
      activeZone === "todos" ||
      (activeZone === "problema"
        ? order.status === "problema"
        : order.zone === activeZone);

    const matchesStatus =
      activeStatus === "todos" ||
      order.status === activeStatus;

    const matchesSearch =
      order.number.toLowerCase().includes(searchTerm.toLowerCase()) ||
      order.products.some(product =>
        product.name.toLowerCase().includes(searchTerm.toLowerCase())
      );

    return matchesZone && matchesStatus && matchesSearch;
  });

  ordersGrid.innerHTML = "";

  if (filteredOrders.length === 0) {
    emptyState.classList.remove("hidden");
    return;
  }

  emptyState.classList.add("hidden");

  // El worker ya pide los pedidos a Shopify ordenados por fecha
  // descendente, así que no hace falta reordenar acá.
  filteredOrders.forEach(order => {
    const card = createOrderCard(order);
    ordersGrid.appendChild(card);
  });
}

function createOrderCard(order) {
  const article = document.createElement("article");
  article.className = "order-card";

  const visibleProducts = order.products.slice(0, 3);

  const totalUnits = order.products.reduce(
    (sum, product) => sum + product.quantity,
    0
  );

  article.innerHTML = `
    <div class="order-card-inner">

      <div class="order-card-top">

        <div>
          <h3 class="order-number">
            ${escapeHtml(order.number)}
          </h3>

          <p class="order-date">
            ${escapeHtml(order.date)}
          </p>
        </div>

        <span class="zone-badge ${
          order.zone === "santiago"
            ? "zone-santiago"
            : "zone-regiones"
        }">
          ${
            order.zone === "santiago"
              ? "Santiago"
              : "Regiones"
          }
        </span>

      </div>

      <div class="order-card-products">

        <div class="order-thumb-group">
          ${visibleProducts
            .map(
              product => `
                <img
                  class="order-thumb"
                  src="${escapeHtml(product.image)}"
                  alt="${escapeHtml(product.name)}"
                  onerror="this.onerror=null;this.src='${PLACEHOLDER_IMAGE}';"
                >
              `
            )
            .join("")}
        </div>

        <div class="order-product-summary">
          ${order.products.length}
          ${
            order.products.length === 1
              ? "producto"
              : "productos"
          }
          ·
          ${totalUnits}
          ${
            totalUnits === 1
              ? "unidad"
              : "unidades"
          }
        </div>

      </div>

      <div class="order-status-row">

        <span class="status-badge status-${order.status}">
          <span class="status-dot"></span>
          ${getStatusLabel(order.status)}
        </span>

        <button
          class="order-view-button"
          type="button"
        >
          Ver pedido →
        </button>

      </div>

    </div>
  `;

  article
    .querySelector(".order-view-button")
    .addEventListener("click", () => {
      openOrder(order.id);
    });

  article.addEventListener("dblclick", () => {
    openOrder(order.id);
  });

  return article;
}

function openOrder(orderId) {
  selectedOrderId = orderId;

  const order = getSelectedOrder();

  if (!order) return;

  modalOrderNumber.textContent = order.number;
  modalOrderDate.textContent =
    `${order.date} · ${order.shipping}`;

  modalZone.textContent =
    order.zone === "santiago"
      ? "Santiago"
      : "Regiones";

  modalZone.className =
    "zone-badge " +
    (order.zone === "santiago"
      ? "zone-santiago"
      : "zone-regiones");

  orderNotesInput.value = order.notes || "";

  renderProgress(order);
  renderProducts(order);
  renderHistory(order);
  updateModalButtons(order);

  modal.classList.remove("hidden");

  document.body.style.overflow = "hidden";
}

function closeModal() {
  modal.classList.add("hidden");

  document.body.style.overflow = "";

  selectedOrderId = null;
}

function renderProgress(order) {
  const statuses = [
    {
      key: "pendiente",
      label: "Pedido recibido"
    },
    {
      key: "bodega",
      label: "Bajado de bodega"
    },
    {
      key: "armando",
      label: "Pedido armado"
    },
    {
      key: "enviado",
      label: "Pedido enviado"
    }
  ];

  let comparisonStatus = order.status;

  if (order.status === "problema") {
    comparisonStatus =
      order.previousStatus || "pendiente";
  }

  const currentIndex = statuses.findIndex(
    status => status.key === comparisonStatus
  );

  progressSteps.innerHTML = statuses
    .map((status, index) => {
      let className = "progress-step";

      if (index < currentIndex) {
        className += " completed";
      }

      if (index === currentIndex) {
        className += " current";
      }

      if (
        order.status === "enviado" &&
        index === currentIndex
      ) {
        className = "progress-step completed";
      }

      return `
        <div class="${className}">

          <span class="progress-step-number">
            ${
              index < currentIndex ||
              order.status === "enviado"
                ? "✓"
                : index + 1
            }
          </span>

          <span class="progress-step-label">
            ${status.label}
          </span>

        </div>
      `;
    })
    .join("");
}

function renderProducts(order) {
  const totalUnits = order.products.reduce(
    (sum, product) => sum + product.quantity,
    0
  );

  modalProductCount.textContent =
    `${order.products.length} productos · ${totalUnits} unidades`;

  modalProducts.innerHTML = order.products
    .map(
      product => `
        <article class="product-item">

          <button
            type="button"
            class="product-image-wrapper product-image-button"
            data-image="${escapeHtml(product.image)}"
            data-product="${escapeHtml(product.name)}"
          >
            <img
              class="product-image"
              src="${escapeHtml(product.image)}"
              alt="${escapeHtml(product.name)}"
              onerror="this.onerror=null;this.src='${PLACEHOLDER_IMAGE}';"
            >
          </button>

          <div class="product-info">

            <h4 class="product-name">
              ${escapeHtml(product.name)}
            </h4>

            ${
              product.variant
                ? `
                  <p class="product-meta">
                    Variante:
                    ${escapeHtml(product.variant)}
                  </p>
                `
                : ""
            }

            <span class="product-quantity">
              Cantidad: ${product.quantity}
            </span>

          </div>

        </article>
      `
    )
    .join("");

  modalProducts
    .querySelectorAll(".product-image-button")
    .forEach(button => {
      button.addEventListener("click", () => {
        openImageViewer(
          button.dataset.image,
          button.dataset.product
        );
      });
    });
}

function openImageViewer(image, productName) {
  if (!imageViewer || !imageViewerImg) return;

  imageViewerImg.src = image;
  imageViewerImg.alt = productName || "Producto";

  imageViewer.classList.remove("hidden");
}

function closeImageViewer() {
  if (!imageViewer || !imageViewerImg) return;

  imageViewer.classList.add("hidden");

  imageViewerImg.src = "";
}

function renderHistory(order) {
  if (!order.history || order.history.length === 0) {
    historyList.innerHTML = `
      <div class="history-item">
        Sin movimientos registrados.
      </div>
    `;

    return;
  }

  historyList.innerHTML = order.history
    .slice()
    .reverse()
    .map(
      item => `
        <div class="history-item">

          ${escapeHtml(item.text)}

          <span class="history-time">
            ${escapeHtml(item.time)}
          </span>

        </div>
      `
    )
    .join("");
}

function updateModalButtons(order) {
  if (order.status === "enviado") {
    nextStatusButton.textContent =
      "Pedido ya enviado";

    nextStatusButton.disabled = true;

    nextStatusButton.style.opacity = "0.5";
  } else {
    nextStatusButton.disabled = false;
    nextStatusButton.style.opacity = "1";

    if (order.status === "problema") {
      nextStatusButton.textContent =
        "Resolver problema";
    } else {
      nextStatusButton.textContent =
        getNextButtonLabel(order.status);
    }
  }

  if (order.status === "problema") {
    problemButton.textContent =
      "✓ Problema registrado";

    problemButton.disabled = true;
    problemButton.style.opacity = "0.5";
  } else {
    problemButton.textContent =
      "⚠ Marcar problema";

    problemButton.disabled = false;
    problemButton.style.opacity = "1";
  }

  const undoableStep = getUndoableStep(order);

  undoButton.classList.toggle("hidden", !undoableStep);

  if (undoableStep) {
    undoButton.textContent =
      `↩ Deshacer (volver a ${getStatusLabel(undoableStep.from)})`;
  }
}

function advanceSelectedOrder() {
  const order = getSelectedOrder();

  if (!order) return;

  if (order.status === "problema") {
    order.status =
      order.previousStatus || "pendiente";

    order.history.push({
      text: "Problema resuelto",
      time: getCurrentDateTime()
    });

    delete order.previousStatus;

    persistOrderStatus(order);

    refreshOpenOrder();

    showToast("Problema resuelto");

    return;
  }

  const nextStatusMap = {
    pendiente: "bodega",
    bodega: "armando",
    armando: "enviado"
  };

  const nextStatus = nextStatusMap[order.status];

  if (!nextStatus) return;

  const previousStatus = order.status;

  order.status = nextStatus;

  // `from` marca esta entrada como un cambio de estado deshacible.
  order.history.push({
    text: getHistoryText(nextStatus),
    time: getCurrentDateTime(),
    from: previousStatus
  });

  persistOrderStatus(order);

  refreshOpenOrder();

  showToast(
    `Pedido actualizado: ${getStatusLabel(nextStatus)}`
  );
}

// Solo se puede deshacer si lo último que pasó en el pedido fue un
// cambio de estado (no una nota ni un problema posterior).
function getUndoableStep(order) {
  const last = order.history[order.history.length - 1];

  return last && last.from ? last : null;
}

function undoLastStep() {
  const order = getSelectedOrder();

  if (!order) return;

  const step = getUndoableStep(order);

  if (!step) return;

  order.history.pop();
  order.status = step.from;

  persistOrderStatus(order);

  refreshOpenOrder();

  showToast(
    `Paso deshecho: vuelve a ${getStatusLabel(step.from)}`
  );
}

function markProblem() {
  const order = getSelectedOrder();

  if (!order) return;

  if (order.status === "problema") return;

  if (order.status === "enviado") {
    showToast(
      "Un pedido enviado no puede marcarse como problema"
    );
    return;
  }

  order.previousStatus = order.status;
  order.status = "problema";

  order.history.push({
    text: "Problema reportado",
    time: getCurrentDateTime()
  });

  persistOrderStatus(order);

  refreshOpenOrder();

  showToast("Problema registrado");
}

function saveNotes() {
  const order = getSelectedOrder();

  if (!order) return;

  order.notes = orderNotesInput.value.trim();

  order.history.push({
    text: order.notes
      ? "Observación actualizada"
      : "Observación eliminada",
    time: getCurrentDateTime()
  });

  persistOrderStatus(order);

  renderHistory(order);
  render();

  showToast("Observación guardada");
}

function refreshOpenOrder() {
  const orderId = selectedOrderId;

  render();

  if (orderId !== null) {
    openOrder(orderId);
  }
}

function getSelectedOrder() {
  return orders.find(
    order => order.id === selectedOrderId
  );
}

function getStatusLabel(status) {
  const labels = {
    pendiente: "Pendiente",
    bodega: "Bodega",
    armando: "Armando",
    enviado: "Enviado",
    problema: "Problema"
  };

  return labels[status] || status;
}

function getNextButtonLabel(status) {
  const labels = {
    pendiente: "Marcar como bajado de bodega",
    bodega: "Marcar como armado",
    armando: "Marcar como enviado"
  };

  return labels[status] || "Avanzar pedido";
}

function getHistoryText(status) {
  const labels = {
    bodega: "Pedido bajado de bodega",
    armando: "Pedido en preparación",
    enviado: "Pedido enviado"
  };

  return labels[status] || "Estado actualizado";
}

function formatDateTime(value) {
  if (!value) return "";

  return new Intl.DateTimeFormat(
    "es-CL",
    {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    }
  ).format(new Date(value));
}

function getCurrentDateTime() {
  return formatDateTime(new Date());
}

function showToast(message) {
  toastMessage.textContent = message;

  toast.classList.remove("hidden");

  clearTimeout(showToast.timeout);

  showToast.timeout = setTimeout(() => {
    toast.classList.add("hidden");
  }, 2300);
}

function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

// ==========================================================
// EVENTOS
// ==========================================================

document
  .querySelectorAll(".filter-button")
  .forEach(button => {
    button.addEventListener("click", () => {
      document
        .querySelectorAll(".filter-button")
        .forEach(item =>
          item.classList.remove("active")
        );

      button.classList.add("active");

      activeZone = button.dataset.zone;

      renderOrders();
    });
  });

document
  .querySelectorAll(".status-filter")
  .forEach(button => {
    button.addEventListener("click", () => {
      document
        .querySelectorAll(".status-filter")
        .forEach(item =>
          item.classList.remove("active")
        );

      button.classList.add("active");

      activeStatus = button.dataset.status;

      renderOrders();
    });
  });

searchOrder.addEventListener("input", event => {
  searchTerm = event.target.value.trim();

  renderOrders();
});

closeModalButton.addEventListener(
  "click",
  closeModal
);

closeModalXButton.addEventListener(
  "click",
  closeModal
);

modal.addEventListener("click", event => {
  if (event.target === modal) {
    closeModal();
  }
});

document.addEventListener(
  "keydown",
  event => {
    if (
      event.key === "Escape" &&
      imageViewer &&
      !imageViewer.classList.contains("hidden")
    ) {
      closeImageViewer();
      return;
    }

    if (
      event.key === "Escape" &&
      !modal.classList.contains("hidden")
    ) {
      closeModal();
    }
  }
);

nextStatusButton.addEventListener(
  "click",
  advanceSelectedOrder
);

problemButton.addEventListener(
  "click",
  markProblem
);

undoButton.addEventListener(
  "click",
  undoLastStep
);

saveNotesButton.addEventListener(
  "click",
  saveNotes
);

refreshOrdersButton.addEventListener(
  "click",
  fetchOrders
);

retryLoadButton.addEventListener(
  "click",
  fetchOrders
);

if (closeImageViewerButton) {
  closeImageViewerButton.addEventListener(
    "click",
    closeImageViewer
  );
}

if (imageViewer) {
  imageViewer.addEventListener(
    "click",
    event => {
      if (event.target === imageViewer) {
        closeImageViewer();
      }
    }
  );
}

fetchOrders();
