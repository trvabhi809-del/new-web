const admin = require("firebase-admin");

const repository = "https://api.github.com/repos/ForceGT/india-toll-plazas/contents/data";
const rawBase = "https://raw.githubusercontent.com/ForceGT/india-toll-plazas/main/data";
const latestSource = `${rawBase}/latest.json`;
const applyChanges = process.argv.includes("--apply");
const includeHistory = process.argv.includes("--history");
const inputPath = process.env.TOLL_DATA_FILE || process.argv.slice(2).find((argument) => !argument.startsWith("--"));
const projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "vasudevfleet-c84d6";

function parseNumber(value) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function rateDate(value) {
  const date = String(value ?? "");
  if (!/^\d{4}-\d{2}-\d{2}T/.test(date)) return date.slice(0, 10);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(date));
}

function sourceRates(record) {
  const source = record.rates && typeof record.rates === "object" ? record.rates : record;
  const result = {};
  const classes = {
    car: ["car", "car"],
    lcv: ["lcv", "lcv"],
    bus: ["bus", "bus"],
    multiAxle: ["multiAxle", "multiaxle"],
    fourToSixAxle: ["fourToSixAxle", "axle_4_6"],
    sevenPlusAxle: ["sevenPlusAxle", "axle_7_plus"],
    hcm: ["hcm", "hcm"],
  };
  for (const [vehicleClass, [canonical, legacy]] of Object.entries(classes)) {
    const nested = source[canonical] && typeof source[canonical] === "object" ? source[canonical]
      : source[legacy] && typeof source[legacy] === "object" ? source[legacy] : {};
    const values = {};
    for (const journey of ["single", "return", "monthly", "commercial"]) {
      const aliases = [
        `${canonical}_${journey}`,
        `${legacy}_${journey}`,
      ];
      const amount = parseNumber(nested[journey] ?? aliases.map((key) => source[key]).find((value) => value !== undefined));
      if (amount !== null && amount >= 0) values[journey] = amount;
    }
    if (Object.keys(values).length) result[vehicleClass] = values;
  }
  return result;
}

function normalizeRecord(record) {
  const location = record.location && typeof record.location === "object" ? record.location : {};
  const road = record.road && typeof record.road === "object" ? record.road : {};
  const ratePeriod = record.ratePeriod && typeof record.ratePeriod === "object" ? record.ratePeriod : {};
  const dataQuality = record.dataQuality && typeof record.dataQuality === "object" ? record.dataQuality : {};
  const id = String(record.id ?? record.tollplaza_id ?? "").trim();
  const name = String(record.name ?? record.tollplaza_name ?? "").trim();
  const latitude = parseNumber(record.latitude ?? location.latitude);
  const longitude = parseNumber(record.longitude ?? location.longitude);
  if (!id || !name || latitude === null || longitude === null || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null;
  const effectiveFrom = rateDate(record.effectiveFrom ?? record.rate_effective_date ?? ratePeriod.effectiveFrom);
  const revisionDue = rateDate(record.revisionDue ?? record.rate_revision_date ?? ratePeriod.revisionDate);
  return {
    ...record,
    id,
    sourceId: record.sourceId ?? null,
    name,
    code: String(record.code ?? record.tollplaza_code ?? "").trim(),
    state: String(record.state ?? record.state_name ?? location.state ?? "").trim(),
    district: String(record.district ?? record.district_name ?? "").trim(),
    highway: String(record.highway ?? record.nh_no ?? location.highway ?? "").trim(),
    chainage: String(record.chainage ?? location.chainage ?? "").trim(),
    latitude,
    longitude,
    projectType: String(record.projectType ?? record.project_type ?? road.projectType ?? "").trim(),
    tollableLengthKm: parseNumber(record.tollableLengthKm ?? record.tollable_length ?? location.tollableLengthKm),
    status: String(record.status ?? (record.active === false ? "inactive" : "active")).toLowerCase(),
    currentRates: sourceRates(record),
    effectiveFrom,
    revisionDue,
    lastVerified: String(record.lastVerified ?? record.last_updated ?? dataQuality.lastUpdated ?? "").slice(0, 10),
    data: {
      source: String(record.data?.source ?? record.data_source ?? dataQuality.source ?? "unknown"),
      confidence: String(record.data?.confidence ?? record.data_confidence ?? dataQuality.confidence ?? "unknown"),
    },
  };
}

async function fetchJson(url) {
  const response = await fetch(url, { headers: { "user-agent": "VasudevFleet toll-data importer" } });
  if (!response.ok) throw new Error(`Could not fetch ${url}: ${response.status} ${response.statusText}`);
  return response.json();
}

function snapshotOrder(name) {
  const monthly = name.match(/^(\d{2})-(\d{4})$/);
  return monthly ? `${monthly[2]}-${monthly[1]}-01` : name.match(/^\d{4}-\d{2}-\d{2}$/)?.[0] || "9999-12-31";
}

async function getSnapshotSources() {
  const entries = await fetchJson(repository);
  const directories = entries.filter((entry) => entry.type === "dir").map((entry) => entry.name).sort((first, second) => snapshotOrder(first).localeCompare(snapshotOrder(second)));
  const sources = [];
  for (const directory of directories) {
    const url = `${rawBase}/${directory}/tollplazas.json`;
    const response = await fetch(url, { headers: { "user-agent": "VasudevFleet toll-data importer" } });
    if (response.ok) sources.push({ url, snapshotName: directory, data: await response.json() });
  }
  return sources;
}

async function loadSources() {
  if (inputPath) {
    const data = JSON.parse(await require("node:fs/promises").readFile(inputPath, "utf8"));
    return [{ url: inputPath, snapshotName: data.dataset?.version || "local", data }];
  }
  if (!includeHistory) return [{ url: latestSource, snapshotName: "latest", data: await fetchJson(latestSource) }];
  const sources = await getSnapshotSources();
  sources.push({ url: latestSource, snapshotName: "latest", data: await fetchJson(latestSource) });
  return sources;
}

function makeHistory(snapshots) {
  const historyByPlaza = new Map();
  for (const { record } of snapshots) {
    const effectiveFrom = record.effectiveFrom;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)) continue;
    const rates = record.currentRates;
    if (Object.keys(rates).length === 0) continue;
    if (!historyByPlaza.has(record.id)) historyByPlaza.set(record.id, new Map());
    historyByPlaza.get(record.id).set(effectiveFrom, {
      effectiveFrom,
      rates,
      source: record.data.source,
      confidence: record.data.confidence,
    });
  }
  for (const histories of historyByPlaza.values()) {
    const sorted = [...histories.values()].sort((first, second) => first.effectiveFrom.localeCompare(second.effectiveFrom));
    for (let index = 0; index < sorted.length; index += 1) {
      const nextDate = sorted[index + 1]?.effectiveFrom;
      if (nextDate) {
        const effectiveTo = new Date(`${nextDate}T00:00:00Z`);
        effectiveTo.setUTCDate(effectiveTo.getUTCDate() - 1);
        sorted[index].effectiveTo = effectiveTo.toISOString().slice(0, 10);
      }
      histories.set(sorted[index].effectiveFrom, sorted[index]);
    }
  }
  return historyByPlaza;
}

function makePlazaEvents(snapshots) {
  const previousByPlaza = new Map();
  const eventsByPlaza = new Map();
  const trackedFields = ["name", "code", "state", "district", "highway", "chainage", "location", "latitude", "longitude", "projectType", "status"];
  for (const { record, snapshotName } of snapshots) {
    const previous = previousByPlaza.get(record.id);
    if (previous) {
      const changes = Object.fromEntries(trackedFields.flatMap((field) => previous[field] === record[field] ? [] : [[field, { old: previous[field], new: record[field] }]]));
      if (Object.keys(changes).length) {
        const statusChange = changes.status;
        const eventType = statusChange?.new === "inactive" ? "PLAZA_CLOSED" : statusChange?.old === "inactive" ? "PLAZA_OPENED" : "PLAZA_MODIFIED";
        if (!eventsByPlaza.has(record.id)) eventsByPlaza.set(record.id, []);
        eventsByPlaza.get(record.id).push({
          eventType,
          observedInSnapshot: snapshotName,
          changes,
          source: record.data.source,
          confidence: record.data.confidence,
        });
      }
    }
    previousByPlaza.set(record.id, record);
  }
  return eventsByPlaza;
}

async function main() {
  const sources = await loadSources();
  const plazaRecords = new Map();
  const snapshots = [];
  let recordsRead = 0;
  let invalidRecords = 0;
  for (const source of sources) {
    const entries = Array.isArray(source.data) ? source.data : Array.isArray(source.data?.tollPlazas) ? source.data.tollPlazas : [];
    recordsRead += entries.length;
    const normalized = entries.map((entry, index) => {
  const record = normalizeRecord(entry);

  if (!record) {
    console.log("INVALID TOLL RECORD:", {
      index,
      id: entry.id ?? entry.tollplaza_id ?? null,
      name: entry.name ?? entry.tollplaza_name ?? null,
      latitude: entry.latitude ?? entry.location?.latitude ?? null,
      longitude: entry.longitude ?? entry.location?.longitude ?? null,
    });
  }

  return record;
});

invalidRecords += normalized.filter((record) => record === null).length;
    for (const record of normalized) {
      if (record) plazaRecords.set(record.id, record);
    }
    snapshots.push(...normalized.filter(Boolean).map((record) => ({ record, snapshotName: source.snapshotName })));
  }

  const historyByPlaza = makeHistory(snapshots);
  const plazaEventsById = makePlazaEvents(snapshots);
  const records = [...plazaRecords.values()];
  const datasetMetadata = sources.find(({ data }) => data?.dataset)?.data.dataset;
  if (datasetMetadata?.recordCount !== undefined && Number(datasetMetadata.recordCount) !== recordsRead) {
    throw new Error(`Dataset declares ${datasetMetadata.recordCount} records but contains ${recordsRead}. Refusing to import an incomplete dataset.`);
  }
  if (applyChanges && invalidRecords > 0) {
    throw new Error(`${invalidRecords} toll records are invalid. Refusing to import a partial collection.`);
  }
  const ratesCount = [...historyByPlaza.values()].reduce((count, histories) => count + histories.size, 0);
  console.log(JSON.stringify({
    projectId,
    mode: applyChanges ? "apply" : "dry-run",
    sources: sources.map(({ url }) => url),
    dataset: datasetMetadata || null,
    recordsRead,
    plazas: records.length,
    invalidRecords,
    rateHistoryRecords: ratesCount,
    plazaHistoryEvents: [...plazaEventsById.values()].reduce((count, events) => count + events.length, 0),
  }, null, 2));
  if (!applyChanges) {
    console.log("Dry run only. Re-run with --apply to write these records to Firestore.");
    return;
  }

  if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.applicationDefault(), projectId });
  const db = admin.firestore();
  const runReference = db.collection("tollImportRuns").doc();
  const startedAt = admin.firestore.FieldValue.serverTimestamp();
  const batchLimit = 400;
  let writes = [];
  const commit = async () => {
    if (!writes.length) return;
    const batch = db.batch();
    for (const write of writes) write(batch);
    await batch.commit();
    writes = [];
  };
  for (const record of records) {
    const { id, ...plaza } = record;
    const plazaReference = db.collection("tollPlazas").doc(id);
    writes.push((batch) => batch.set(plazaReference, { tollId: id, ...plaza, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true }));
    const histories = [...(historyByPlaza.get(id) || new Map()).values()].sort((first, second) => first.effectiveFrom.localeCompare(second.effectiveFrom));
    let previousRates;
    for (const history of histories) {
      const historyReference = plazaReference.collection("rateHistory").doc(history.effectiveFrom.replaceAll("-", "_"));
      writes.push((batch) => batch.set(historyReference, history, { merge: true }));
      if (previousRates && JSON.stringify(previousRates) !== JSON.stringify(history.rates)) {
        const eventReference = plazaReference.collection("history").doc(`rate_${history.effectiveFrom.replaceAll("-", "_")}`);
        const event = {
          eventType: "RATE_CHANGE",
          effectiveDate: history.effectiveFrom,
          previousRates,
          newRates: history.rates,
          source: history.source,
          confidence: history.confidence,
        };
        writes.push((batch) => batch.set(eventReference, event, { merge: true }));
      }
      previousRates = history.rates;
    }
    for (const event of plazaEventsById.get(id) || []) {
      const eventReference = plazaReference.collection("history").doc(`${event.eventType.toLowerCase()}_${event.observedInSnapshot.replaceAll("/", "_")}`);
      writes.push((batch) => batch.set(eventReference, event, { merge: true }));
    }
    if (writes.length >= batchLimit) await commit();
  }
  await commit();
  if (datasetMetadata) {
    await db.collection("tollDatasets").doc("master").set({ ...datasetMetadata, importedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
  }
  await runReference.set({
    source: datasetMetadata?.source || "ForceGT/india-toll-plazas",
    sourceUrls: sources.map(({ url }) => url),
    recordsRead,
    recordsImported: records.length,
    recordsInvalid: invalidRecords,
    rateHistoryRecords: ratesCount,
    plazaHistoryEvents: [...plazaEventsById.values()].reduce((count, events) => count + events.length, 0),
    startedAt,
    completedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  console.log(`Imported ${records.length} plazas and ${ratesCount} effective-rate records.`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
