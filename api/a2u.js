import * as StellarSdk from "@stellar/stellar-sdk";

const PI_API = "https://api.minepi.com/v2";
const HORIZON = "https://api.testnet.minepi.com";
const PASSPHRASE = "Pi Testnet";

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  try {
    const key = String(req.query.key || "");
    if (!process.env.A2U_ADMIN_KEY || key !== process.env.A2U_ADMIN_KEY) {
      return res
        .status(401)
        .json({ error: "unauthorized: call it with ?key=<A2U_ADMIN_KEY>" });
    }

    const uid = String(req.query.uid || "").trim();
    if (!uid) return res.status(400).json({ error: "uid is required" });

    const amount = Number(req.query.amount || "0.01");
    if (!(amount > 0))
      return res
        .status(400)
        .json({ error: "amount must be a positive number" });

    const apiKey = process.env.PI_API_KEY;
    const seed = process.env.PI_APP_WALLET_SEED;
    if (!apiKey)
      return res.status(500).json({ error: "PI_API_KEY is not set" });
    if (!seed)
      return res.status(500).json({ error: "PI_APP_WALLET_SEED is not set" });

    const keypair = StellarSdk.Keypair.fromSecret(seed);
    const piHeaders = {
      Authorization: "Key " + apiKey,
      "Content-Type": "application/json",
    };

    // 1) create the App-to-User payment on the Pi platform
    const createRes = await fetch(PI_API + "/payments", {
      method: "POST",
      headers: piHeaders,
      body: JSON.stringify({
        payment: {
          amount: amount,
          memo: "A2U test",
          metadata: { type: "a2u-test" },
          uid: uid,
        },
      }),
    });
    const created = await createRes.json();
    if (!createRes.ok) {
      return res
        .status(400)
        .json({ step: "create", http: createRes.status, pi: created });
    }

    const identifier = created.identifier;
    const destination = created.to_address || created.recipient;
    if (!identifier || !destination) {
      return res
        .status(502)
        .json({
          step: "create",
          error: "Pi did not return an identifier or a destination",
          pi: created,
        });
    }

    const server = new StellarSdk.Horizon.Server(HORIZON);

    // 2) the recipient wallet must exist on the testnet
    try {
      await server.loadAccount(destination);
    } catch (e) {
      return res.status(400).json({
        step: "load-destination",
        error: "recipient wallet not found on testnet",
        identifier: identifier,
        destination: destination,
      });
    }

    // 3) the app wallet must exist and be funded
    let sourceAccount;
    try {
      sourceAccount = await server.loadAccount(keypair.publicKey());
    } catch (e) {
      return res.status(400).json({
        step: "load-source",
        error: "app wallet not found on testnet (needs testnet Pi)",
        address: keypair.publicKey(),
      });
    }

    // 4) build and sign the transaction
    const baseFee = await server.fetchBaseFee();
    const tx = new StellarSdk.TransactionBuilder(sourceAccount, {
      fee: String(baseFee),
      networkPassphrase: PASSPHRASE,
      timebounds: { minTime: 0, maxTime: Math.floor(Date.now() / 1000) + 180 },
    })
      .addOperation(
        StellarSdk.Operation.payment({
          destination: destination,
          asset: StellarSdk.Asset.native(),
          amount: amount.toFixed(7),
        })
      )
      .addMemo(StellarSdk.Memo.text(identifier.slice(0, 28)))
      .build();

    tx.sign(keypair);

    // 5) submit to the blockchain
    let txid;
    try {
      const submitted = await server.submitTransaction(tx);
      txid = submitted.hash;
    } catch (e) {
      const data = e.response && e.response.data ? e.response.data : null;
      return res.status(502).json({
        step: "submit",
        identifier: identifier,
        destination: destination,
        error: e.message,
        resultCodes: data && data.extras ? data.extras.result_codes : null,
        hint: "op_underfunded or tx_insufficient_balance means the app wallet needs testnet Pi.",
      });
    }

    // 6) complete the payment on the Pi platform
    const completeRes = await fetch(
      PI_API + "/payments/" + identifier + "/complete",
      {
        method: "POST",
        headers: piHeaders,
        body: JSON.stringify({ txid: txid }),
      }
    );
    let payment = await completeRes.json();

    // 7) wait until Pi has verified the blockchain transaction
    for (let i = 0; i < 8; i++) {
      const s = payment && payment.status;
      if (s && s.transaction_verified && s.developer_completed) break;
      await new Promise((r) => setTimeout(r, 3000));
      const pollRes = await fetch(PI_API + "/payments/" + identifier, {
        headers: piHeaders,
      });
      payment = await pollRes.json();
    }

    const status = payment && payment.status ? payment.status : payment;
    const ok = !!(
      status &&
      status.transaction_verified &&
      status.developer_completed
    );

    return res.status(200).json({
      ok: ok,
      uid: uid,
      identifier: identifier,
      destination: destination,
      txid: txid,
      status: status,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}