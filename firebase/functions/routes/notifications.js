const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { defineSecret } = require("firebase-functions/params");
const { getApps, initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const webpush = require("web-push");

const VAPID_PUBLIC_KEY = defineSecret("VAPID_PUBLIC_KEY");
const VAPID_PRIVATE_KEY = defineSecret("VAPID_PRIVATE_KEY");
const VAPID_SUBJECT = "https://vasudevfleet-c84d6.web.app";

function db() {
  const app = getApps().find((candidate) => candidate.name === "[DEFAULT]") ?? initializeApp();
  return getFirestore(app);
}

exports.notifyAdminsOfJobArrival = onDocumentCreated({
  document: "jobArrivalNotifications/{notificationId}",
  secrets: [VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY],
}, async (event) => {
  const notification = event.data?.data();
  if (!notification) return;

  const database = db();
  const admins = await database.collection("users").where("isAdmin", "==", true).get();

  const targets = [];
  for (const admin of admins.docs) {
    const [subscriptions, readState] = await Promise.all([
      admin.ref.collection("pushSubscriptions").get(),
      admin.ref.collection("notificationState").doc("arrivals").get(),
    ]);
    if (subscriptions.empty) continue;

    const readAt = readState.data()?.readAt;
    const unreadQuery = readAt
      ? database.collection("jobArrivalNotifications").where("createdAt", ">", readAt)
      : database.collection("jobArrivalNotifications");
    const { count } = (await unreadQuery.count().get()).data();

    for (const subscriptionDocument of subscriptions.docs) {
      targets.push({ subscriptionDocument, unreadCount: count });
    }
  }
  if (!targets.length) return;

  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY.value(), VAPID_PRIVATE_KEY.value());

  const vehicle = String(notification.vehicleNumber || "Vehicle");
  const phaseLabel = notification.phase === "unloading" ? "unloading" : "loading";
  const location = String(notification.location || "");
  const buildPayload = (unreadCount) => JSON.stringify({
    title: `${vehicle} reached ${phaseLabel} point`,
    body: `Trip ${String(notification.tripId ?? "")}${location ? ` · ${location}` : ""}`,
    link: `/jobs?jobId=${encodeURIComponent(String(notification.jobId ?? ""))}`,
    notificationId: event.params.notificationId,
    unreadCount,
  });

  await Promise.all(targets.map(async ({ subscriptionDocument, unreadCount }) => {
    try {
      await webpush.sendNotification(subscriptionDocument.data().subscription, buildPayload(unreadCount), { TTL: 86400, urgency: "high" });
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 410) await subscriptionDocument.ref.delete();
      else console.error("Web push failed", error.statusCode, error.body);
    }
  }));
});
