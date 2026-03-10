require("dotenv").config();

const express = require("express");
const nodemailer = require("nodemailer");
const { Connection, PublicKey } = require("@solana/web3.js");

const app = express();
const PORT = Number(process.env.PORT || 3000);

const RPC_URL = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const WATCH_ADDRESSES = (process.env.WATCH_ADDRESSES || "")
  .split(",")
  .map((a) => a.trim())
  .filter(Boolean);

const PYUSD_MINT = process.env.PYUSD_MINT;
const TOKEN_SYMBOL = process.env.TOKEN_SYMBOL || "PYUSD";

const EMAIL_HOST = process.env.EMAIL_HOST;
const EMAIL_PORT = Number(process.env.EMAIL_PORT || 587);
const EMAIL_USER = process.env.EMAIL_USER;
const EMAIL_PASS = process.env.EMAIL_PASS;
const EMAIL_TO = process.env.EMAIL_TO;

if (!WATCH_ADDRESSES.length) {
  console.error("No WATCH_ADDRESSES found in .env");
  process.exit(1);
}

if (!PYUSD_MINT) {
  console.error("No PYUSD_MINT found in .env");
  process.exit(1);
}

const connection = new Connection(RPC_URL, "confirmed");

const transporter = nodemailer.createTransport({
  host: EMAIL_HOST,
  port: EMAIL_PORT,
  secure: false,
  auth: {
    user: EMAIL_USER,
    pass: EMAIL_PASS,
  },
});

const tokenAccountToOwner = new Map();       // token account -> wallet owner
const lastSeenSignatureByTokenAccount = new Map();

function shortAddr(a) {
  return `${a.slice(0, 6)}...${a.slice(-6)}`;
}

async function sendEmail(subject, text) {
  await transporter.sendMail({
    from: EMAIL_USER,
    to: EMAIL_TO,
    subject,
    text,
  });
}

async function getPyusdTokenAccounts(ownerAddress) {
  const owner = new PublicKey(ownerAddress);
  const mint = new PublicKey(PYUSD_MINT);

  const res = await connection.getParsedTokenAccountsByOwner(owner, { mint });

  return res.value.map((item) => ({
    tokenAccount: item.pubkey.toBase58(),
    owner: ownerAddress,
  }));
}

async function initializeTokenAccounts() {
  for (const owner of WATCH_ADDRESSES) {
    try {
      const accounts = await getPyusdTokenAccounts(owner);

      if (!accounts.length) {
        console.log(`No PYUSD token account found yet for ${owner}`);
        continue;
      }

      for (const acc of accounts) {
        tokenAccountToOwner.set(acc.tokenAccount, acc.owner);

        const sigs = await connection.getSignaturesForAddress(
          new PublicKey(acc.tokenAccount),
          { limit: 1 }
        );

        lastSeenSignatureByTokenAccount.set(
          acc.tokenAccount,
          sigs.length ? sigs[0].signature : null
        );

        console.log(`Watching PYUSD token account ${acc.tokenAccount} for wallet ${owner}`);
      }
    } catch (err) {
      console.error(`Failed to initialize token account for ${owner}:`, err.message);
    }
  }
}

function tokenAmountFromEntry(entry) {
  // parsed transaction entries usually include uiTokenAmount
  const ui = entry?.uiTokenAmount;
  if (!ui) return 0;

  if (ui.uiAmount !== null && ui.uiAmount !== undefined) {
    return Number(ui.uiAmount);
  }

  const amt = Number(ui.amount || 0);
  const decimals = Number(ui.decimals || 0);
  return amt / Math.pow(10, decimals);
}

async function processSignatureForTokenAccount(tokenAccount, ownerWallet, signature) {
  const tx = await connection.getParsedTransaction(signature, {
    maxSupportedTransactionVersion: 0,
    commitment: "confirmed",
  });

  if (!tx || !tx.meta) return;

  const pre = tx.meta.preTokenBalances || [];
  const post = tx.meta.postTokenBalances || [];

  let preAmount = 0;
  let postAmount = 0;

  for (const entry of pre) {
    if (
      entry.owner === ownerWallet &&
      entry.mint === PYUSD_MINT &&
      entry.accountIndex !== undefined
    ) {
      preAmount += tokenAmountFromEntry(entry);
    }
  }

  for (const entry of post) {
    if (
      entry.owner === ownerWallet &&
      entry.mint === PYUSD_MINT &&
      entry.accountIndex !== undefined
    ) {
      postAmount += tokenAmountFromEntry(entry);
    }
  }

  const received = postAmount - preAmount;

  if (received > 0) {
    const subject = `${TOKEN_SYMBOL} received: ${received}`;
    const body = [
      `A watched wallet received ${TOKEN_SYMBOL}.`,
      ``,
      `Wallet: ${ownerWallet}`,
      `Short: ${shortAddr(ownerWallet)}`,
      `Amount: ${received} ${TOKEN_SYMBOL}`,
      `Mint: ${PYUSD_MINT}`,
      `Signature: ${signature}`,
      `Explorer: https://solscan.io/tx/${signature}`,
    ].join("\n");

    await sendEmail(subject, body);
    console.log(`Email sent: ${received} ${TOKEN_SYMBOL} to ${ownerWallet}`);
  }
}

async function checkTokenAccount(tokenAccount, ownerWallet) {
  const lastSeen = lastSeenSignatureByTokenAccount.get(tokenAccount) || undefined;

  const options = lastSeen ? { until: lastSeen, limit: 10 } : { limit: 10 };

  const sigs = await connection.getSignaturesForAddress(
    new PublicKey(tokenAccount),
    options
  );

  if (!sigs.length) return;

  const ordered = sigs.slice().reverse();

  for (const sigInfo of ordered) {
    await processSignatureForTokenAccount(tokenAccount, ownerWallet, sigInfo.signature);
  }

  lastSeenSignatureByTokenAccount.set(tokenAccount, sigs[0].signature);
}

async function refreshAndPoll() {
  // In case a wallet gets its PYUSD token account created later
  for (const owner of WATCH_ADDRESSES) {
    try {
      const accounts = await getPyusdTokenAccounts(owner);
      for (const acc of accounts) {
        if (!tokenAccountToOwner.has(acc.tokenAccount)) {
          tokenAccountToOwner.set(acc.tokenAccount, acc.owner);
          lastSeenSignatureByTokenAccount.set(acc.tokenAccount, null);
          console.log(`Discovered new PYUSD token account ${acc.tokenAccount} for ${owner}`);
        }
      }
    } catch (err) {
      console.error(`Refresh failed for ${owner}:`, err.message);
    }
  }

  for (const [tokenAccount, ownerWallet] of tokenAccountToOwner.entries()) {
    try {
      await checkTokenAccount(tokenAccount, ownerWallet);
    } catch (err) {
      console.error(`Check failed for ${tokenAccount}:`, err.message);
    }
  }
}

app.get("/", (req, res) => {
  res.send("PYUSD Solana email notifier is running.");
});

app.listen(PORT, async () => {
  console.log(`Server running on port ${PORT}`);
  await initializeTokenAccounts();
  await refreshAndPoll();
  setInterval(refreshAndPoll, 30000);
});
