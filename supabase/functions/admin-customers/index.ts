import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json",
      },
    });

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    if (req.method !== "POST") {
      return json({
        success: false,
        error: "Méthode non autorisée.",
      }, 405);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!supabaseUrl || !anonKey || !serviceKey) {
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
    const authClient = createClient(supabaseUrl, anonKey);

    const { data: authData, error: authError } =
      await authClient.auth.getUser(token);

    if (authError || !authData.user) {
      return json({
        success: false,
        error: "Session invalide.",
      }, 401);
    }

    // Accès serveur uniquement après vérification de l'administrateur.
    const db = createClient(supabaseUrl, serviceKey);

    const { data: profile, error: profileError } = await db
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

    let body: any;

    try {
      body = await req.json();
    } catch {
      return json({
        success: false,
        error: "Corps de requête invalide.",
      }, 400);
    }

    // Récupération complète d'un client.
    async function getCustomerDetails(customerId: string) {
      const { data: customer, error } = await db
        .from("customers")
        .select("*")
        .eq("id", customerId)
        .maybeSingle();

      if (error) throw error;
      if (!customer) return null;

      const { data: vehicles, error: vehicleError } = await db
        .from("customer_vehicles")
        .select("*")
        .eq("customer_id", customerId);

      if (vehicleError) throw vehicleError;

      const customerVehicles = vehicles || [];
      const vehicleIds = customerVehicles.map((v) => v.id);

      let cards: any[] = [];
      let washHistory: any[] = [];

      if (vehicleIds.length > 0) {
        const { data: cardData, error: cardError } = await db
          .from("loyalty_cards")
          .select("*")
          .in("customer_vehicle_id", vehicleIds);

        if (cardError) throw cardError;

        cards = cardData || [];

        // Waschvorgänge und zugehörige Transaktionen laden.
        const { data: washData, error: washError } = await db
          .from("vehicles")
          .select(`
            id,
            vehicle_type,
            price,
            created_at,
            customer_vehicle_id,
            transactions (
              id,
              transaction_number,
              payment_method,
              amount,
              status,
              created_at,
              wash_date,
              original_amount,
              discount_amount,
              offer_name
            )
          `)
          .in("customer_vehicle_id", vehicleIds);

        if (washError) throw washError;

        // WICHTIG:
        // Das Dashboard erwartet eine flache Liste von Waschvorgängen.
        // Deshalb werden die verschachtelten Transaktionen hier abgeflacht.
        washHistory = (washData || []).flatMap((vehicle: any) =>
          (vehicle.transactions || [])
            .filter((transaction: any) =>
              transaction.status === "completed"
            )
            .map((transaction: any) => ({
              ...transaction,
              vehicle_type: vehicle.vehicle_type,
              wash_category: transaction.offer_name || "Lavage",
              amount: transaction.amount,
            }))
        );

        washHistory.sort((a: any, b: any) => {
          const dateA = new Date(
            a.wash_date || a.created_at || 0
          ).getTime();

          const dateB = new Date(
            b.wash_date || b.created_at || 0
          ).getTime();

          return dateB - dateA;
        });
      }

      // Treuekarten inklusive Einlösungen und Stempel.
      const loyaltyCards = [];

      for (const card of cards) {
        const { data: redemptions, error: redemptionError } =
          await db
            .from("loyalty_redemptions")
            .select("*")
            .eq("loyalty_card_id", card.id);

        if (redemptionError) throw redemptionError;

        const { data: stamps, error: stampError } =
          await db
            .from("loyalty_stamps")
            .select("*")
            .eq("loyalty_card_id", card.id);

        if (stampError) throw stampError;

        loyaltyCards.push({
          ...card,
          redemptions: redemptions || [],
          stamps: stamps || [],
        });
      }

      // Geburtstagsaktionen.
      const { data: birthdayRedemptions, error: birthdayError } =
        await db
          .from("birthday_redemptions")
          .select("*")
          .eq("customer_id", customerId);

      if (birthdayError) throw birthdayError;

      return {
        ...customer,

        vehicles: customerVehicles.map((vehicle) => ({
          ...vehicle,
          loyalty_cards: loyaltyCards.filter(
            (card) => card.customer_vehicle_id === vehicle.id
          ),
        })),

        loyalty_cards: loyaltyCards,
        wash_history: washHistory,

        loyalty_redemptions: loyaltyCards.flatMap(
          (card) => card.redemptions
        ),

        birthday_redemptions: birthdayRedemptions || [],
      };
    }

// ACTION 0: Archivierte Kunden auflisten.

if (body.action === "list_archived") {
  const { data: archivedRows, error: archivedError } = await db
    .from("customers")
    .select("id")
    .not("archived_at", "is", null)
    .order("archived_at", { ascending: false })
    .limit(100);

  if (archivedError) throw archivedError;

  const customers = [];

  for (const row of archivedRows || []) {
    const customer = await getCustomerDetails(row.id);

    if (customer && customer.archived_at) {
      customers.push(customer);
    }
  }

  return json({
    success: true,
    customers,
  });
}

    // ACTION 1: Kundensuche.
    // Unterstützt Name, Telefonnummer und Kennzeichen.
    // Der bisherige Request { search: "..." } bleibt kompatibel.

    if (!body.action || body.action === "search") {
      const search = String(body.search || "").trim();

      if (search.length < 2) {
        return json({
          success: false,
          error: "Entrez au moins deux caractères.",
        }, 400);
      }

      const pattern = `%${search}%`;

      const [nameResult, phoneResult, plateResult] =
        await Promise.all([
          db.from("customers")
            .select("id")
            .is("archived_at", null)
            .ilike("full_name", pattern),

          db.from("customers")
            .select("id")
            .is("archived_at", null)
            .ilike("phone", pattern),

          db.from("customer_vehicles")
            .select("customer_id")
            .ilike("license_plate", pattern),
        ]);

      if (nameResult.error) throw nameResult.error;
      if (phoneResult.error) throw phoneResult.error;
      if (plateResult.error) throw plateResult.error;

      const ids = new Set<string>();

      for (const row of nameResult.data || []) {
        ids.add(row.id);
      }

      for (const row of phoneResult.data || []) {
        ids.add(row.id);
      }

      for (const row of plateResult.data || []) {
        if (row.customer_id) {
          ids.add(row.customer_id);
        }
      }

      if (ids.size === 0) {
        return json({
          success: true,
          customers: [],
        });
      }

      const customers = [];

      for (const id of ids) {
        const customer = await getCustomerDetails(id);

        if (customer && !customer.archived_at) {
          customers.push(customer);
        }
      }

      return json({
        success: true,
        customers,
      });
    }

    // ACTION 2: Kundendaten bearbeiten.

    if (body.action === "update") {
      const customerId = body.customer_id;

      if (
        typeof customerId !== "string" ||
        !UUID_REGEX.test(customerId)
      ) {
        return json({
          success: false,
          error: "Identifiant client invalide.",
        }, 400);
      }

      const { data: existing, error: existingError } = await db
        .from("customers")
        .select("id, archived_at")
        .eq("id", customerId)
        .maybeSingle();

      if (existingError) throw existingError;

      if (!existing || existing.archived_at) {
        return json({
          success: false,
          error: "Client introuvable ou archivé.",
        }, 404);
      }

      const updates: Record<string, any> = {
        updated_at: new Date().toISOString(),
      };

      // CLIENT: NOM

      if ("full_name" in body) {
        if (
          body.full_name !== null &&
          typeof body.full_name !== "string"
        ) {
          return json({
            success: false,
            error: "Nom invalide.",
          }, 400);
        }

        updates.full_name = body.full_name?.trim() || null;
      }

      // CLIENT: TÉLÉPHONE

      if ("phone" in body) {
        if (
          body.phone !== null &&
          typeof body.phone !== "string"
        ) {
          return json({
            success: false,
            error: "Téléphone invalide.",
          }, 400);
        }

        updates.phone = body.phone?.trim() || null;
      }

      // CLIENT: DATE DE NAISSANCE

      if ("date_of_birth" in body) {
        const dob = body.date_of_birth;

        if (
          dob !== null &&
          (
            typeof dob !== "string" ||
            !/^\d{4}-\d{2}-\d{2}$/.test(dob) ||
            Number.isNaN(Date.parse(`${dob}T00:00:00Z`)) ||
            new Date(`${dob}T00:00:00Z`).toISOString().slice(0, 10) !== dob
          )
        ) {
          return json({
            success: false,
            error: "Date de naissance invalide.",
          }, 400);
        }

        updates.date_of_birth = dob;
      }

      // VÉHICULE: VALIDATION

      const hasVehicleInput =
        "vehicle_type" in body ||
        "license_plate" in body;

      let vehicleType: string | null = null;
      let licensePlate: string | null = null;
      let shouldSaveVehicle = false;

      if (hasVehicleInput) {
        if (
          typeof body.vehicle_type !== "string" ||
          typeof body.license_plate !== "string"
        ) {
          return json({
            success: false,
            error: "Type de véhicule et immatriculation invalides.",
          }, 400);
        }

        vehicleType = body.vehicle_type.trim();
        licensePlate = body.license_plate.trim();

        // Les deux champs vides = aucune modification du véhicule.

        if (vehicleType !== "" || licensePlate !== "") {
          if (!vehicleType || !licensePlate) {
            return json({
              success: false,
              error: "Le type de véhicule et l'immatriculation sont obligatoires.",
            }, 400);
          }

          shouldSaveVehicle = true;
        }
      }

      // VÉRIFIER QU'IL Y A AU MOINS UNE MODIFICATION

      const hasCustomerUpdates = Object.keys(updates).length > 1;

      if (!hasCustomerUpdates && !hasVehicleInput) {
        return json({
          success: false,
          error: "Aucune modification fournie.",
        }, 400);
      }

      // VÉHICULE: RECHERCHER LE VÉHICULE EXISTANT

      let existingVehicle: { id: string } | null = null;

      if (shouldSaveVehicle) {
        const { data: vehicles, error: vehiclesError } = await db
          .from("customer_vehicles")
          .select("id")
          .eq("customer_id", customerId)
          .limit(2);

        if (vehiclesError) throw vehiclesError;

        if (vehicles && vehicles.length > 1) {
          return json({
            success: false,
            error: "Plusieurs véhicules sont déjà associés à ce client. Veuillez vérifier les données.",
          }, 409);
        }

        existingVehicle = vehicles && vehicles.length === 1
          ? vehicles[0]
          : null;
      }

      // CLIENT: ENREGISTRER LES MODIFICATIONS

      if (hasCustomerUpdates) {
        const { error: updateError } = await db
          .from("customers")
          .update(updates)
          .eq("id", customerId)
          .is("archived_at", null);

        if (updateError) throw updateError;
      }

      // VÉHICULE: MODIFIER OU CRÉER

      if (shouldSaveVehicle) {
        if (existingVehicle) {
          const { error: vehicleUpdateError } = await db
            .from("customer_vehicles")
            .update({
              vehicle_type: vehicleType,
              license_plate: licensePlate,
            })
            .eq("id", existingVehicle.id)
            .eq("customer_id", customerId);

          if (vehicleUpdateError) throw vehicleUpdateError;
        } else {
          const { error: vehicleInsertError } = await db
            .from("customer_vehicles")
            .insert({
              customer_id: customerId,
              vehicle_type: vehicleType,
              license_plate: licensePlate,
            });

          if (vehicleInsertError) throw vehicleInsertError;
        }
      }

      // RÉCUPÉRER LE CLIENT ACTUALISÉ

      const updatedCustomer = await getCustomerDetails(customerId);

      return json({
        success: true,
        message: "Client modifié avec succès.",
        customer: updatedCustomer,
      });
    }

    // ACTION 3: Client archiver.
    // Les données historiques ne sont pas supprimées.

    if (body.action === "archive") {
      const customerId = body.customer_id;

      if (
        typeof customerId !== "string" ||
        !UUID_REGEX.test(customerId)
      ) {
        return json({
          success: false,
          error: "Identifiant client invalide.",
        }, 400);
      }

      const { data: customer, error: customerError } = await db
        .from("customers")
        .select("id, archived_at")
        .eq("id", customerId)
        .maybeSingle();

      if (customerError) throw customerError;

      if (!customer) {
        return json({
          success: false,
          error: "Client introuvable.",
        }, 404);
      }

      if (customer.archived_at) {
        return json({
          success: false,
          error: "Ce client est déjà archivé.",
        }, 400);
      }

      const now = new Date().toISOString();

      const { error: archiveError } = await db
        .from("customers")
        .update({
          archived_at: now,
          updated_at: now,
        })
        .eq("id", customerId);

      if (archiveError) throw archiveError;

      return json({
        success: true,
        message: "Client archivé avec succès.",
      });
    }

    // ACTION 4: Client restaurer.

    if (body.action === "restore") {
      const customerId = body.customer_id;

      if (
        typeof customerId !== "string" ||
        !UUID_REGEX.test(customerId)
      ) {
        return json({
          success: false,
          error: "Identifiant client invalide.",
        }, 400);
      }

      const { data: customer, error: customerError } = await db
        .from("customers")
        .select("id, archived_at")
        .eq("id", customerId)
        .maybeSingle();

      if (customerError) throw customerError;

      if (!customer || !customer.archived_at) {
        return json({
          success: false,
          error: "Client archivé introuvable.",
        }, 404);
      }

      const { error: restoreError } = await db
        .from("customers")
        .update({
          archived_at: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", customerId);

      if (restoreError) throw restoreError;

      return json({
        success: true,
        message: "Client restauré avec succès.",
      });
    }

    return json({
      success: false,
      error: "Action non autorisée.",
    }, 400);

  } catch (error) {
    console.error("admin-customers error:", error);

    return json({
      success: false,
      error: error instanceof Error
        ? error.message
        : "Erreur interne.",
    }, 500);
  }
});