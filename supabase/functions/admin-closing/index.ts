import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json",
      },
    });

  try {
    if (req.method !== "POST") {
      return json({
        success: false,
        error: "Méthode non autorisée.",
      }, 405);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");

    if (!supabaseUrl || !anonKey) {
      return json({
        success: false,
        error: "Configuration Supabase manquante.",
      }, 500);
    }

    const authHeader = req.headers.get("Authorization");

    if (!authHeader?.startsWith("Bearer ")) {
      return json({
        success: false,
        error: "Session administrateur manquante.",
      }, 401);
    }

    const token = authHeader.slice(7);

    const supabase = createClient(supabaseUrl, anonKey, {
      global: {
        headers: {
          Authorization: authHeader,
        },
      },
    });

    // 1. Vérifier la session
    const { data: authData, error: authError } =
      await supabase.auth.getUser(token);

    if (authError || !authData.user) {
      return json({
        success: false,
        error: "Session invalide.",
      }, 401);
    }

    // 2. Vérifier le profil administrateur actif
    const { data: profile, error: profileError } =
      await supabase
        .from("profiles")
        .select("role, is_active")
        .eq("id", authData.user.id)
        .maybeSingle();

    if (
      profileError ||
      !profile ||
      profile.role !== "admin" ||
      profile.is_active !== true
    ) {
      return json({
        success: false,
        error: "Accès administrateur refusé.",
      }, 403);
    }

    // 3. Lire la demande
    let body: any;

    try {
      body = await req.json();
    } catch {
      return json({
        success: false,
        error: "Corps de requête invalide.",
      }, 400);
    }

    if (!body || typeof body.action !== "string") {
      return json({
        success: false,
        error: "Action manquante.",
      }, 400);
    }

    // 4. Date actuelle selon le fuseau de Lomé
    const today = new Date().toLocaleDateString("en-CA", {
      timeZone: "Africa/Lome",
    });

    // 5. ACTION : CLÔTURE DÉFINITIVE
    if (body.action === "close") {

      if (body.date && body.date !== today) {
        return json({
          success: false,
          error: "Seule la journée actuelle peut être clôturée.",
        }, 400);
      }

      const { data: closing, error: closingError } =
        await supabase.rpc("close_daily_wash", {
  p_expected: {
    date: body.date,
    preview: body.preview,
  },
});

      if (closingError) {
        console.error("Erreur RPC close_daily_wash:", closingError);

        return json({
          success: false,
          error: closingError.message ||
            "Impossible de clôturer la journée.",
        }, 400);
      }

      if (!closing || closing.success !== true) {
        return json({
          success: false,
          error: "La clôture n'a pas été confirmée par la base de données.",
        }, 500);
      }

      return json({
        success: true,
        message: "Clôture journalière effectuée avec succès.",
        closing: closing,
      });
    }

    // 6. ACTION : PRÉVISUALISATION
    if (body.action === "preview") {

      const requestedDate = body.date || today;

      if (
        typeof requestedDate !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(requestedDate)
      ) {
        return json({
          success: false,
          error: "Date invalide. Format attendu : YYYY-MM-DD.",
        }, 400);
      }

      const parsedDate = new Date(`${requestedDate}T00:00:00Z`);

      if (
        Number.isNaN(parsedDate.getTime()) ||
        parsedDate.toISOString().slice(0, 10) !== requestedDate
      ) {
        return json({
          success: false,
          error: "Date calendrier invalide.",
        }, 400);
      }

      if (requestedDate > today) {
        return json({
          success: false,
          error: "Une date future ne peut pas être prévisualisée.",
        }, 400);
      }

      // Vérifier si la journée est déjà clôturée
      const { data: existingClosing, error: existingError } =
        await supabase
          .from("daily_closings")
          .select("*")
          .eq("closing_date", requestedDate)
          .maybeSingle();

      if (existingError) {
        throw existingError;
      }

      if (existingClosing) {
        return json({
          success: true,
          date: requestedDate,
          already_closed: true,
          closing: existingClosing,
        });
      }

      // Récupérer les transactions
      const { data: transactions, error: transactionsError } =
        await supabase
          .from("transactions")
          .select("amount, payment_method")
          .eq("status", "completed")
          .eq("wash_date", requestedDate);

      if (transactionsError) {
        throw transactionsError;
      }

      // Récupérer les dépenses
      const { data: expenses, error: expensesError } =
        await supabase
          .from("expenses")
          .select("amount")
          .eq("expense_date", requestedDate);

      if (expensesError) {
        throw expensesError;
      }

      const rows = transactions || [];
      const expenseRows = expenses || [];

      const cash = rows
        .filter((row) => row.payment_method === "cash")
        .reduce((sum, row) => sum + Number(row.amount || 0), 0);

      const tmoney = rows
        .filter((row) => row.payment_method === "tmoney")
        .reduce((sum, row) => sum + Number(row.amount || 0), 0);

      const flooz = rows
        .filter((row) => row.payment_method === "flooz")
        .reduce((sum, row) => sum + Number(row.amount || 0), 0);

      const revenue = rows.reduce(
        (sum, row) => sum + Number(row.amount || 0),
        0
      );

      const totalExpenses = expenseRows.reduce(
        (sum, row) => sum + Number(row.amount || 0),
        0
      );

      return json({
        success: true,
        date: requestedDate,
        already_closed: false,
        preview: {
          vehicles_washed: rows.length,
          total_revenue: revenue,
          cash_revenue: cash,
          tmoney_revenue: tmoney,
          flooz_revenue: flooz,
          total_expenses: totalExpenses,
          net_profit: revenue - totalExpenses,
        },
      });
    }

    // 7. Action inconnue
    return json({
      success: false,
      error: "Action non autorisée.",
    }, 400);

  } catch (error) {
    console.error("admin-closing error:", error);

    return json({
      success: false,
      error: error instanceof Error
        ? error.message
        : "Erreur interne.",
    }, 500);
  }
});
