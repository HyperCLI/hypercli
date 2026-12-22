"""Billing API"""
import json
import re
from dataclasses import dataclass
from typing import TYPE_CHECKING
from ._private_http import checked_base, request_once
from .http import APIError

if TYPE_CHECKING:
    from .http import HTTPClient


@dataclass
class Balance:
    total: str
    rewards: str
    paid: str
    available: str
    currency: str = "USD"
    decimals: int = 2
    pending_reservations: str = "0"
    user_id: str = ""

    @classmethod
    def from_dict(cls, data: dict) -> "Balance":
        return cls(
            total=data.get("total_balance", "0"),
            rewards=data.get("rewards_balance", "0"),
            paid=data.get("balance", "0"),
            available=data.get("available_balance", "0"),
            currency=data.get("currency") or "USD",
            decimals=data.get("decimals") if data.get("decimals") is not None else 2,
            pending_reservations=data.get("pending_reservations") or "0",
            user_id=data.get("user_id") or "",
        )


@dataclass(frozen=True)
class TopUpCodeBalance:
    paid: str
    paid_units: int
    rewards: str
    rewards_units: int
    total: str
    total_units: int
    pending_reservations: str
    pending_reservations_units: int
    available: str
    available_units: int
    currency: str
    decimals: int
    premium_paused: bool


@dataclass(frozen=True)
class TopUpCodeRedemption:
    transaction_id: str
    amount_units: int
    amount_usd: str
    rewards: bool
    adjustment_count: int
    new_balance: TopUpCodeBalance


def _redemption(data: dict, code: str, credential: str) -> TopUpCodeRedemption:
    def money(usd, units):
        if type(units) is not int or not -(2**63) <= units < 2**63:
            return False
        whole, fraction = divmod(abs(units), 1_000_000)
        return usd == f"{'-' if units < 0 else ''}{whole}.{fraction:06d}"

    def safe_id(value):
        # A voucher can be just "4", which occurs in every UUIDv4.
        return isinstance(value, str) and value != code and credential not in value

    b = data["new_balance"]
    owner = data["user_id"]
    tx = data["transaction_id"]
    if not (
        safe_id(owner) and 1 <= len(owner) <= 36 and owner.isprintable()
        and not any(c.isspace() for c in owner) and owner == b["user_id"]
        and safe_id(tx) and re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", tx)
        and type(data["rewards"]) is bool and type(b["premium_paused"]) is bool
        and type(data["adjustment_count"]) is int and data["adjustment_count"] >= 0
        and money(data["amount_usd"], data["amount_units"]) and data["amount_units"] > 0
        and b["currency"] == "USD" and type(b["decimals"]) is int and b["decimals"] == 6
        and all(money(b[key], b[key + "_units"]) for key in (
            "balance", "rewards_balance", "total_balance", "pending_reservations", "available_balance"))
        and b["pending_reservations_units"] >= 0
        and b["balance_units"] + b["rewards_balance_units"] == b["total_balance_units"]
        and b["total_balance_units"] - b["pending_reservations_units"] == b["available_balance_units"]
    ):
        raise ValueError("Invalid top-up receipt")
    return TopUpCodeRedemption(
        transaction_id=tx,
        amount_units=data["amount_units"], amount_usd=data["amount_usd"],
        rewards=data["rewards"], adjustment_count=data["adjustment_count"],
        new_balance=TopUpCodeBalance(
            paid=b["balance"], paid_units=b["balance_units"],
            rewards=b["rewards_balance"], rewards_units=b["rewards_balance_units"],
            total=b["total_balance"], total_units=b["total_balance_units"],
            pending_reservations=b["pending_reservations"],
            pending_reservations_units=b["pending_reservations_units"],
            available=b["available_balance"], available_units=b["available_balance_units"],
            currency=b["currency"], decimals=b["decimals"], premium_paused=b["premium_paused"],
        ),
    )


@dataclass
class Transaction:
    id: str
    user_id: str
    amount: int
    amount_usd: float
    transaction_type: str
    status: str
    rewards: bool
    job_id: str | None
    created_at: str
    updated_at: str = ""
    expires_at: str | None = None
    meta: dict | None = None

    @classmethod
    def from_dict(cls, data: dict) -> "Transaction":
        return cls(
            id=data.get("id", ""),
            user_id=data.get("user_id", ""),
            amount=data.get("amount", 0),
            amount_usd=data.get("amount_usd", 0),
            transaction_type=data.get("transaction_type", ""),
            status=data.get("status", ""),
            rewards=data.get("rewards", False),
            job_id=data.get("job_id"),
            created_at=data.get("created_at", ""),
            updated_at=data.get("updated_at", ""),
            expires_at=data.get("expires_at"),
            meta=data.get("meta"),
        )


@dataclass
class TransactionList:
    """One filtered page of transactions plus the server's total row count."""

    transactions: list[Transaction]
    total_count: int


@dataclass
class TopUpCheckoutSession:
    """A Stripe Checkout session for balance top-ups."""

    session_id: str
    checkout_url: str
    message: str = ""

    @classmethod
    def from_dict(cls, data: dict) -> "TopUpCheckoutSession":
        return cls(
            session_id=data.get("session_id", ""),
            checkout_url=data.get("checkout_url", ""),
            message=data.get("message", ""),
        )


class Billing:
    """Billing API wrapper"""

    def __init__(self, http: "HTTPClient"):
        self._http = http

    def redeem_topup_code(self, code: str) -> TopUpCodeRedemption:
        """Credit this owner once. Check transactions if the receipt is lost."""
        if not isinstance(code, str) or not code.strip():
            raise ValueError("Top-up code required")
        code = code.strip()
        credential = self._http.api_key
        if not credential or not re.fullmatch(r"[!-~]+", credential):
            raise ValueError("Valid API key required for top-up redemption")
        try:
            base = checked_base(self._http.base_url)
        except ValueError:
            base = None
        if base is None:
            raise ValueError("Invalid product API base; top-up request not sent")
        unknown = "Top-up outcome unknown; check balance and transactions before retrying"
        status = None
        try:
            status, _, data = request_once(
                base, "POST", f"{base.path}/api/topup-codes/redeem",
                headers=self._http.headers, timeout=self._http.timeout,
                read_statuses=(200,), body=json.dumps({"code": code}).encode(),
            )
            if status == 200:
                return _redemption(json.loads(data), code, credential)
        except Exception:
            # Transport and decode exceptions can retain the request or echo the code.
            pass
        if status is None or 200 <= status < 300:
            raise RuntimeError(unknown)
        detail = unknown if status >= 500 else "Top-up redemption rejected"
        raise APIError(status, detail, method="POST")

    def balance(self) -> Balance:
        """Get account balance"""
        data = self._http.get("/api/balance")
        return Balance.from_dict(data)

    def transactions(self, limit: int = 50, page: int = 1) -> list[Transaction]:
        """List transactions"""
        data = self._http.get("/api/tx", params={"page": page, "page_size": limit})
        return [Transaction.from_dict(tx) for tx in data.get("transactions", [])]

    def list_transactions(self, *, page: int = 1, page_size: int = 50,
                          transaction_type: str | None = None, status: str | None = None,
                          job_id: str | None = None) -> TransactionList:
        """List transactions with filters and pagination metadata (ts billing.ts:109).

        Optional filters narrow by transaction type, status or job id; the
        envelope carries the row page plus the server's ``total_count``.
        """
        params: dict[str, str | int] = {"page": page, "page_size": page_size}
        if transaction_type:
            params["transaction_type"] = transaction_type
        if status:
            params["status"] = status
        if job_id:
            params["job_id"] = job_id
        data = self._http.get("/api/tx", params=params)
        rows = [Transaction.from_dict(tx) for tx in data.get("transactions", [])]
        return TransactionList(rows, int(data.get("total_count") or len(rows)))

    def get_transaction(self, transaction_id: str) -> Transaction:
        """Get a specific transaction"""
        data = self._http.get(f"/api/tx/{transaction_id}")
        return Transaction.from_dict(data)

    def create_top_up_checkout(self, amount: float) -> TopUpCheckoutSession:
        """Create a typed Stripe top-up checkout session result."""
        if amount <= 0:
            raise ValueError("amount must be greater than 0")
        data = self._http.post("/api/stripe/top_up", json={"amount": amount})
        return TopUpCheckoutSession.from_dict(data)
