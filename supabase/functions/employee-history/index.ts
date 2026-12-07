import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://mtprod94-droid.github.io",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function getLomeDate(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Lome",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function getNextDate(date: string): string {
  const [year, month, day] = date.split("-").map(Number);

  const next = new Date(Date.UTC(year, month - 1, day + 1));

  return [
    next.getUTCFullYear(),
    String(next.getUTCMonth() + 1).padStart(2, "0"),
    String(next.getUTCDate()).padStart(2, "0"),
  ].join("-");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const jsonHeaders = {
    ...corsHeaders,
    "Content-Type": "application/json",
  };

  try {
    if (req.method !== "POST") {
      return new Response(
        JSON.stringify({ error: "Méthode non autorisée." }),
        { status: 405, headers: jsonHeaders },
      );
    }

    const authHeader = req.headers.get("Authorization");

    if (!authHeader?.startsWith("Bearer ")) {
      return new Response(
        JSON.stringify({ error: "Authentification requise." }),
        { status: 401, headers: jsonHeaders },
      );
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      {
        global: {
          headers: {
            Authorization: authHeader,
          },
        },
      },
    );

    const token = authHeader.replace("Bearer ", "");

    const { data: authData, error: authError } =
      await supabase.auth.getUser(token);

    if (authError || !authData.user) {
      return new Response(
        JSON.stringify({ error: "Session invalide." }),
        { status: 401, headers: jsonHeaders },
      );
    }

    const userId = authData.user.id;

    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("role, is_active")
      .eq("id", userId)
      .single();

    if (
      profileError ||
      !profile ||
      profile.role !== "employee" ||
      profile.is_active !== true
    ) {
      return new Response(
        JSON.stringify({ error: "Accès refusé." }),
        { status: 403, headers: jsonHeaders },
      );
    }

    // --------------------------------------------------
    // 1. Bezahlte Wäschen laden
    // --------------------------------------------------

    const { data: transactions, error: transactionError } =
      await supabase
        .from("transactions")
        .select(
          "id, transaction_number, vehicle_id, amount, payment_method, created_at",
        )
        .eq("employee_id", userId)
        .order("created_at", { ascending: false })
        .limit(100);

    if (transactionError) {
      throw transactionError;
    }

    const vehicleIds = [
      ...new Set(
        (transactions || [])
          .map((transaction) => transaction.vehicle_id)
          .filter(Boolean),
      ),
    ];

    let vehicles: any[] = [];

    if (vehicleIds.length > 0) {
      const { data, error } = await supabase
        .from("vehicles")
        .select("id, vehicle_type")
        .in("id", vehicleIds);

      if (error) {
        throw error;
      }

      vehicles = data || [];
    }

    const vehicleMap = new Map(
      vehicles.map((vehicle) => [
        vehicle.id,
        vehicle.vehicle_type,
      ]),
    );

    const paidHistory = (transactions || []).map((transaction) => ({
      ...transaction,
      vehicle_type:
        vehicleMap.get(transaction.vehicle_id) || "Inconnu",
      wash_type: "paid",
    }));

    // --------------------------------------------------
    // 2. Eigene persönliche Gratiswäschen laden
    // --------------------------------------------------

    const {
      data: personalFreeWashes,
      error: personalFreeWashError,
    } = await supabase.rpc("get_my_personal_free_wash_history");

    if (personalFreeWashError) {
      throw personalFreeWashError;
    }

    const personalHistory = (personalFreeWashes || []).map(
      (wash: any) => ({
        id: wash.id,
        transaction_number: null,
        vehicle_id: null,
        amount: 0,
        payment_method: "Gratuit personnel",
        created_at: wash.created_at,
        wash_date: wash.wash_date,
        vehicle_type: wash.vehicle_type,
        wash_type: "personal_free",
      }),
    );

    // --------------------------------------------------
    // 3. Boss-Wäschen laden
    // --------------------------------------------------

    const { data: bossWashes, error: bossWashError } =
      await supabase
        .from("boss_washes")
        .select("id, vehicle_type, wash_date, created_at")
        .eq("employee_id", userId)
        .order("created_at", { ascending: false })
        .limit(100);

    if (bossWashError) {
      throw bossWashError;
    }

    const bossHistory = (bossWashes || []).map((wash: any) => ({
      id: wash.id,
      transaction_number: null,
      vehicle_id: null,
      amount: 0,
      payment_method: "Lavage Boss",
      created_at: wash.created_at,
      wash_date: wash.wash_date,
      vehicle_type: wash.vehicle_type,
      wash_type: "boss",
    }));

    // --------------------------------------------------
    // 4. Alle Wäschen zusammenführen
    // --------------------------------------------------

    const history = [
      ...paidHistory,
      ...personalHistory,
      ...bossHistory,
    ]
      .sort(
        (a, b) =>
          new Date(b.created_at).getTime() -
          new Date(a.created_at).getTime(),
      )
      .slice(0, 100);

    // --------------------------------------------------
    // 5. Tagesstatistik nach Lomé-Kalendertag
    // --------------------------------------------------

    const today = getLomeDate();
    const tomorrow = getNextDate(today);

    const startOfDay = `${today}T00:00:00+00:00`;
    const startOfTomorrow = `${tomorrow}T00:00:00+00:00`;

    const { data: dailyTransactions, error: dailyError } =
      await supabase
        .from("transactions")
        .select("amount")
        .eq("employee_id", userId)
        .eq("status", "completed")
        .gte("created_at", startOfDay)
        .lt("created_at", startOfTomorrow);

    if (dailyError) {
      throw dailyError;
    }

    const dailyPaidWashes = dailyTransactions?.length || 0;

    const dailyPersonalFreeWashes = (
      personalFreeWashes || []
    ).filter((wash: any) => wash.wash_date === today).length;

    const { data: dailyBossWashes, error: dailyBossError } =
      await supabase
        .from("boss_washes")
        .select("id")
        .eq("employee_id", userId)
        .eq("wash_date", today);

    if (dailyBossError) {
      throw dailyBossError;
    }

    const dailyBossWashCount = dailyBossWashes?.length || 0;

    // Alle tatsächlich gewaschenen Fahrzeuge zählen.
    // Boss-Wäschen und persönliche Gratiswäschen
    // erzeugen keinen Umsatz.

    const dailyWashes =
      dailyPaidWashes +
      dailyPersonalFreeWashes +
      dailyBossWashCount;

    // Umsatz ausschließlich aus bezahlten Wäschen.

    const dailyRevenue = (dailyTransactions || []).reduce(
      (total, transaction) =>
        total + Number(transaction.amount),
      0,
    );

    // --------------------------------------------------
    // 6. Antwort
    // --------------------------------------------------

    return new Response(
      JSON.stringify({
        success: true,
        history,
        personal_free_washes: personalHistory,
        boss_washes: bossHistory,
        stats: {
          dailyWashes,
          dailyPaidWashes,
          dailyPersonalFreeWashes,
          dailyBossWashes: dailyBossWashCount,
          dailyRevenue,
        },
      }),
      { status: 200, headers: jsonHeaders },
    );
  } catch (error) {
    console.error("Employee history error:", error);

    return new Response(
      JSON.stringify({
        error: "Impossible de charger l'historique.",
      }),
      { status: 500, headers: jsonHeaders },
    );
  }
});