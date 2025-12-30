const pdfInput = document.getElementById("pdfInput");
const fileInfo = document.getElementById("fileInfo");
const langSelect = document.getElementById("langSelect");
const pagesPerPartSelect = document.getElementById("pagesPerPart");

const startBtn = document.getElementById("startBtn");
const extractBtn = document.getElementById("extractBtn");

const statusMsg = document.getElementById("statusMsg");
const progressFill = document.getElementById("progressFill");
const progressText = document.getElementById("progressText");

const resultBox = document.getElementById("result");
const partsList = document.getElementById("partsList");

// Web Speech
const speechBox = document.getElementById("speechBox");
const voiceSelect = document.getElementById("voiceSelect");
const speakBtn = document.getElementById("speakBtn");
const pauseBtn = document.getElementById("pauseBtn");
const resumeBtn = document.getElementById("resumeBtn");
const stopBtn = document.getElementById("stopBtn");
const textPreview = document.getElementById("textPreview");

let eventSource = null;
let extractedText = "";

function setStatus(text) {
  statusMsg.textContent = `Status: ${text}`;
}

function setProgress(p) {
  const v = Math.max(0, Math.min(100, Number(p) || 0));
  progressFill.style.width = `${v}%`;
  progressText.textContent = `${v}%`;
}

function closeStream() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
}

function resetUI() {
  setStatus("aguardando...");
  setProgress(0);

  resultBox.classList.add("hidden");
  partsList.innerHTML = "";

  speechBox.classList.add("hidden");
  textPreview.value = "";
  extractedText = "";
}

pdfInput.addEventListener("change", () => {
  const file = pdfInput.files?.[0];
  fileInfo.textContent = file
    ? `Arquivo: ${file.name} (${Math.round(file.size / 1024)} KB)`
    : "Nenhum arquivo selecionado.";
  resetUI();
});

function requireFileOrWarn() {
  const file = pdfInput.files?.[0];
  if (!file) {
    setStatus("selecione um PDF primeiro.");
    return null;
  }
  return file;
}

async function createJob(file, pagesPerPart) {
  const form = new FormData();
  form.append("pdf", file);
  form.append("lang", langSelect.value);
  form.append("pagesPerPart", String(pagesPerPart));

  const resp = await fetch("/api/jobs", { method: "POST", body: form });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data?.error || "Erro ao criar job");
  return data.jobId;
}

function renderParts(parts) {
  partsList.innerHTML = "";

  if (!parts || parts.length === 0) {
    partsList.innerHTML = `<div class="muted">Nenhuma parte foi gerada.</div>`;
    return;
  }

  for (const p of parts) {
    const card = document.createElement("div");
    card.className = "partCard";

    card.innerHTML = `
      <div class="partTop">
        <div>
          <div class="partTitle">Parte ${p.index}</div>
          <div class="partMeta">Páginas ${p.startPage} – ${p.endPage}</div>
        </div>

        <a class="buttonLink" href="${p.audioUrl}" download>
          Baixar Parte ${p.index}
        </a>
      </div>

      <audio controls src="${p.audioUrl}"></audio>
    `;

    partsList.appendChild(card);
  }
}

function openProgressStream(jobId, onDone) {
  closeStream();
  eventSource = new EventSource(`/api/jobs/${jobId}/stream`);

  eventSource.addEventListener("progress", (ev) => {
    const data = JSON.parse(ev.data);

    setStatus(data.message || data.status);
    setProgress(data.progress);

    if (data.status === "done") {
      closeStream();
      onDone?.(data);
    }

    if (data.status === "error") {
      closeStream();
      setStatus(`erro: ${data.error || "falha ao processar"}`);
      startBtn.disabled = false;
      extractBtn.disabled = false;
    }
  });

  eventSource.onerror = () => {
    setStatus("conexão do progresso instável (SSE). Se travar, recarregue a página.");
  };
}

// ===== Converter em Áudio (por partes) =====
startBtn.addEventListener("click", async () => {
  const file = requireFileOrWarn();
  if (!file) return;

  resetUI();
  startBtn.disabled = true;
  extractBtn.disabled = true;

  try {
    const pagesPerPart = Number(pagesPerPartSelect.value || 10);

    setStatus("criando job...");
    const jobId = await createJob(file, pagesPerPart);

    setStatus("processando...");
    openProgressStream(jobId, (data) => {
      // Quando finaliza, vem data.parts
      resultBox.classList.remove("hidden");
      renderParts(data.parts || []);

      setStatus("concluído!");
      setProgress(100);
      startBtn.disabled = false;
      extractBtn.disabled = false;
    });

  } catch (err) {
    console.error(err);
    setStatus(`erro: ${err.message}`);
    startBtn.disabled = false;
    extractBtn.disabled = false;
  }
});

// ===== Extrair texto + Web Speech =====
extractBtn.addEventListener("click", async () => {
  const file = requireFileOrWarn();
  if (!file) return;

  resetUI();
  startBtn.disabled = true;
  extractBtn.disabled = true;

  try {
    const pagesPerPart = Number(pagesPerPartSelect.value || 10);

    setStatus("criando job (extrair texto)...");
    const jobId = await createJob(file, pagesPerPart);

    openProgressStream(jobId, async () => {
      setStatus("pegando texto extraído...");
      const resp = await fetch(`/api/jobs/${jobId}/text`);
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error || "Não consegui obter o texto");

      extractedText = data.text || "";
      textPreview.value = extractedText.slice(0, 3000);
      speechBox.classList.remove("hidden");

      loadVoices();
      setStatus("texto disponível! Escolha uma voz e clique em Ler.");
      startBtn.disabled = false;
      extractBtn.disabled = false;
    });

  } catch (err) {
    console.error(err);
    setStatus(`erro: ${err.message}`);
    startBtn.disabled = false;
    extractBtn.disabled = false;
  }
});

// ===== Web Speech API =====
function webSpeechSupported() {
  return "speechSynthesis" in window && "SpeechSynthesisUtterance" in window;
}

function loadVoices() {
  voiceSelect.innerHTML = "";

  if (!webSpeechSupported()) {
    const opt = document.createElement("option");
    opt.textContent = "Web Speech não suportado neste navegador";
    voiceSelect.appendChild(opt);
    speakBtn.disabled = true;
    pauseBtn.disabled = true;
    resumeBtn.disabled = true;
    stopBtn.disabled = true;
    return;
  }

  const voices = speechSynthesis.getVoices();

  if (!voices || voices.length === 0) {
    const opt = document.createElement("option");
    opt.textContent = "Nenhuma voz disponível (Linux pode variar). Use o MP3.";
    voiceSelect.appendChild(opt);
  } else {
    voices.forEach((v, idx) => {
      const opt = document.createElement("option");
      opt.value = String(idx);
      opt.textContent = `${v.name} (${v.lang})`;
      voiceSelect.appendChild(opt);
    });
  }
}

if (webSpeechSupported()) {
  speechSynthesis.onvoiceschanged = loadVoices;
}

function speakExtractedText() {
  if (!webSpeechSupported()) {
    setStatus("Web Speech não suportado neste navegador.");
    return;
  }

  const voices = speechSynthesis.getVoices();
  if (!voices || voices.length === 0) {
    setStatus("Nenhuma voz disponível no sistema/navegador. Use o MP3.");
    return;
  }

  if (!extractedText) {
    setStatus("Não há texto extraído ainda.");
    return;
  }

  const MAX_SPEAK_CHARS = 4000;
  const textToSpeak = extractedText.slice(0, MAX_SPEAK_CHARS);

  const utter = new SpeechSynthesisUtterance(textToSpeak);
  utter.lang = (langSelect.value === "en") ? "en-US" : "pt-BR";

  const idx = Number(voiceSelect.value || 0);
  if (voices[idx]) utter.voice = voices[idx];

  utter.onstart = () => setStatus("Web Speech: lendo...");
  utter.onend = () => setStatus("Web Speech: finalizado.");
  utter.onerror = () => setStatus("Web Speech: falha ao ler.");

  speechSynthesis.cancel();
  speechSynthesis.speak(utter);
}

speakBtn.addEventListener("click", speakExtractedText);
pauseBtn.addEventListener("click", () => webSpeechSupported() && speechSynthesis.pause());
resumeBtn.addEventListener("click", () => webSpeechSupported() && speechSynthesis.resume());
stopBtn.addEventListener("click", () => webSpeechSupported() && speechSynthesis.cancel());

resetUI();
