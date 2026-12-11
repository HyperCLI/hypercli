"""Billing API"""
from dataclasses import dataclass
from typing import TYPE_CHECKING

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

    @classmethod
    def from_dict(cls, data: dict) -> "TopUpCheckoutSession":
        return cls(session_id=data.get("session_id", ""), checkout_url=data.get("checkout_url", ""))


class Billing:
    """Billing API wrapper"""

    def __init__(self, http: "HTTPClient"):
        self._http = http

    def balance(self) -> Balance:
        """Get account balance"""
        data = self._http.get("/api/balance")
        return Balance.from_dict(data)

    def balance_details(self) -> Balance:
        """Alias for balance() when callers want the richer shape explicitly."""
        return self.balance()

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

    def create_stripe_top_up(self, amount: float) -> dict:
        """Create a Stripe checkout session to top up the account balance.

        Returns a dict with ``checkout_url``, ``session_id``, and ``message``.
        """
        if amount <= 0:
            raise ValueError("amount must be greater than 0")
        return self._http.post("/api/stripe/top_up", json={"amount": amount})
