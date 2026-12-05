import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://mtprod94-droid.github.io",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const respond = (body: object, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json",
      },
    });

  if (req.method !== "POST") {
    return respond({ error: "Méthode non autorisée." }, 405);
  }

  const authHeader = req.headers.get("Authorization");

  if (!authHeader?.startsWith("Bearer ")) {
    return respond({ error: "Authentification requise." }, 401);
  }

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      {
        global: {
          headers: {
            Authorization: authHeader,
          },
        },
      }
    );

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return respond({ error: "Session invalide." }, 401);
    }

    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("role, is_active")
      .eq("id", user.id)
      .single();

    if (profileError || !profile || !profile.is_active) {
      return respond(
        { error: "Compte inactif ou introuvable." },
        403
      );
    }

    if (!["employee", "admin"].includes(profile.role)) {
      return respond(
        { error: "Accès réservé aux employés et administrateurs." },
        403
      );
    }

    const body = await req.json();

    const fullName =
      typeof body.full_name === "string"
        ? body.full_name.trim()
        : "";

    const phone =
      typeof body.phone === "string"
        ? body.phone.trim()
        : "";

    const licensePlate =
      typeof body.license_plate === "string"
        ? body.license_plate.trim()
        : "";

    const vehicleType = body.vehicle_type;
    const paymentMethod = body.payment_method;
    const updatePhone = body.update_phone === true;

    if (!["moto", "small_car", "suv"].includes(vehicleType)) {
      return respond(
        { error: "Type de véhicule invalide." },
        400
      );
    }

    if (!["cash", "tmoney", "flooz"].includes(paymentMethod)) {
      return respond(
        { error: "Mode de paiement invalide." },
        400
      );
    }

    const hasCustomerData =
      fullName !== "" || phone !== "" || licensePlate !== "";

    // =====================================================
    // LAUFKUNDE: OHNE KUNDENDATEN
    // =====================================================

    if (!hasCustomerData) {
      const { data, error } = await supabase.rpc(
        "register_wash",
        {
          p_vehicle_type: vehicleType,
          p_payment_method: paymentMethod,
        }
      );

      if (error) {
        console.error("Walk-in wash error:", error);

        return respond(
          {
            error:
              error.message ||
              "Impossible d'enregistrer le lavage.",
          },
          400
        );
      }

      const transaction = Array.isArray(data)
        ? data[0]
        : data;

      if (!transaction) {
        return respond(
          { error: "La transaction n'a pas été confirmée." },
          400
        );
      }

      return respond(
        {
          success: true,
          customer_type: "walk_in",
          customer_id: null,
          customer_vehicle_id: null,
          loyalty_card_id: null,
          already_registered: false,
          transaction,
        },
        201
      );
    }

    // =====================================================
    // STAMMKUNDE: VOLLSTÄNDIGE KUNDENDATEN ERFORDERLICH
    // =====================================================

    if (!fullName) {
      return respond(
        { error: "Le nom du client est obligatoire." },
        400
      );
    }

    if (!phone) {
      return respond(
        { error: "Le numéro de téléphone est obligatoire." },
        400
      );
    }

    if (!licensePlate) {
      return respond(
        { error: "Le numéro d'immatriculation est obligatoire." },
        400
      );
    }

    const { data, error } = await supabase.rpc(
      "register_customer_wash",
      {
        p_full_name: fullName,
        p_phone: phone,
        p_license_plate: licensePlate,
        p_vehicle_type: vehicleType,
        p_payment_method: paymentMethod,
        p_update_phone: updatePhone,
        p_date_of_birth: body.date_of_birth || null,
      }
    );

    if (error) {
      console.error("Register customer wash error:", error);

      return respond(
        {
          error:
            error.message ||
            "Impossible d'enregistrer le lavage.",
        },
        400
      );
    }

    if (!data || data.success !== true) {
      return respond(
        { error: "La transaction n'a pas été confirmée." },
        400
      );
    }

    return respond(
      {
        success: true,
        customer_type: "registered_customer",
        customer_id: data.customer_id,
        customer_vehicle_id: data.customer_vehicle_id,
        loyalty_card_id: data.loyalty_card_id,
        already_registered: data.already_registered,
        transaction: data.transaction,
      },
      201
    );

  } catch (error) {
    console.error("Unexpected error:", error);

    return respond(
      { error: "Erreur interne du serveur." },
      500
    );
  }
});