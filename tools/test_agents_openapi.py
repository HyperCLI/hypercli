"""Offline tests for the public Room contract and per-surface OpenAPI merge.

The Agents backend is never imported. Each exporter replays one surface of
main.app.openapi() into the committed docs/agents-openapi.json. Merge tests
replay synthetic documents in any order over a stale snapshot.
"""

import json
import unittest
from pathlib import Path

import _agents_openapi
from export_agents_deployments_openapi import deployment_path
from export_agents_rooms_openapi import ROOM_SCHEMA_PREFIXES, room_path
from export_agents_skills_openapi import skills_path
from export_agents_webhooks_openapi import webhooks_path


SKILLS = {"path_filter": skills_path, "owned_prefix": "Skill", "noun": "skills"}
ROOMS = {"path_filter": room_path, "owned_prefix": ROOM_SCHEMA_PREFIXES, "noun": "room"}
WEBHOOKS = {"path_filter": webhooks_path, "owned_prefix": "Webhook", "noun": "webhooks"}
SURFACES = (SKILLS, ROOMS, WEBHOOKS)

ORDERS = (
    ("skills, rooms, webhooks", SKILLS, ROOMS, WEBHOOKS),
    ("rooms, webhooks, skills", ROOMS, WEBHOOKS, SKILLS),
    ("webhooks, skills, rooms", WEBHOOKS, SKILLS, ROOMS),
    ("webhooks, rooms, skills, doubled", WEBHOOKS, ROOMS, SKILLS, WEBHOOKS, ROOMS, SKILLS),
)

SKILL_REMOVED = "/agents/skills/{skill_id}"
ROOM_ADDED = "/agents/room-invitations/{invitation_id}/accept"
WEBHOOK_COLLECTION = "/agents/deployments/{agent_id}/webhooks"
WEBHOOK_ITEM = "/agents/deployments/{agent_id}/webhooks/{webhook_id}"
# Belongs to no surface and drifted upstream: not theirs to publish.
UNOWNED_DRIFT = "/agents/sessions/{session_id}"


def get(schema, **operation):
    """A minimal path item: one GET answering `schema`, or the shared Error."""
    return {"get": {
        "responses": {
            "200": {"description": "ok", "content": {
                "application/json": {"schema": {"$ref": f"#/components/schemas/{schema}"}}}},
            "default": {"description": "error", "content": {
                "application/json": {"schema": {"$ref": "#/components/schemas/Error"}}}},
        },
        **operation,
    }}


def backend():
    """main.app.openapi() today: all surfaces moved, and so did one unowned path."""
    return {
        "openapi": "3.1.0",
        # Document-level fields are not part of any surface.
        "info": {"title": "HyperCLI Agents", "version": "exported"},
        "paths": {
            "/agents": get("Error"),
            "/agents/rooms": get("RoomOut", security=[{"AgentKey": []}]),
            "/agents/rooms/{room_id}": get("RoomOut"),
            ROOM_ADDED: get("RoomMemberOut"),
            "/agents/skills": get("SkillOut", security=[{"AgentKey": []}]),
            WEBHOOK_COLLECTION: get("WebhookRegistration", security=[{"AgentKey": []}]),
            WEBHOOK_ITEM: get("WebhookRegistration", security=[{"AgentKey": []}]),
            UNOWNED_DRIFT: get("Error", summary="drifted upstream"),
            "/agents/sessions/{session_id}/artifacts": get("Error"),
        },
        "components": {
            "schemas": {
                "Error": {"type": "object"},
                "SkillOut": {"type": "object", "properties": {"artifacts": {"type": "array"}}},
                "RoomOut": {"type": "object", "properties": {"budgets": {"type": "array"}}},
                "RoomMemberOut": {"type": "object"},
                "WebhookRegistration": {
                    "type": "object",
                    "properties": {"kind": {"type": "string", "enum": ["trigger", "chat"]}},
                    "additionalProperties": False,
                },
            },
            "securitySchemes": {"AgentKey": {"type": "http", "scheme": "bearer"}},
        },
    }


def committed():
    """docs/agents-openapi.json as last committed: stale in all surfaces, with
    paths of each surface ahead of, between and behind the others'."""
    return {
        "openapi": "3.1.0",
        "info": {"title": "HyperCLI Agents", "version": "committed"},
        "paths": {
            "/agents": get("Error"),
            "/agents/skills": get("SkillOut"),
            "/agents/rooms/{room_id}": get("RoomOut"),
            WEBHOOK_COLLECTION: get("WebhookRegistration"),
            SKILL_REMOVED: get("SkillOut"),
            UNOWNED_DRIFT: get("Error"),
            "/agents/rooms": get("RoomOut"),
            WEBHOOK_ITEM: get("WebhookRegistration"),
            "/agents/sessions/{session_id}/artifacts": get("Error"),
        },
        "components": {
            "schemas": {
                "Error": {"type": "object"},
                "SkillOut": {"type": "object"},
                "RoomOut": {"type": "object"},
                "WebhookRegistration": {"type": "object"},
            },
            "securitySchemes": {"AgentKey": {"type": "http", "scheme": "bearer"}},
        },
    }


class DeploymentPath(unittest.TestCase):
    def test_selects_only_create_and_item_routes(self):
        for path in ("/agents/deployments", "/agents/deployments/{agent_id}"):
            self.assertTrue(deployment_path(path))
        for path in (
            "/agents/deployments/{agent_id}/start",
            "/agents/deployments/{agent_id}/routes",
            "/agents/deployments/{agent_id}/webhooks",
            "/agents/sessions/{session_id}",
        ):
            self.assertFalse(deployment_path(path))


class RoomContract(unittest.TestCase):
    def test_participant_access_and_context_rosters(self):
        snapshot = json.loads((Path(__file__).resolve().parents[1] / "docs/agents-openapi.json").read_text())
        for path, schema in (
            ("/agents/rooms/{room_id}/participants", "RoomAccessRoster"),
            ("/agents/sessions/{session_id}/room/participant-access", "RoomAccessRoster"),
            ("/agents/sessions/{session_id}/room/participants", "RoomParticipants"),
        ):
            with self.subTest(path=path):
                response = snapshot["paths"][path]["get"]["responses"]["200"]
                self.assertEqual(response["content"]["application/json"]["schema"]["$ref"],
                                 f"#/components/schemas/{schema}")

        schemas = snapshot["components"]["schemas"]
        roster = schemas["RoomAccessRoster"]
        self.assertIn("participants", roster["required"])
        self.assertEqual(roster["properties"]["participants"]["items"]["$ref"],
                         "#/components/schemas/RoomParticipantAccess")
        for model, field in ((roster, "session_id"), (schemas["RoomParticipantAccess"], "session_grant_id")):
            self.assertIn(field, model["required"])
            self.assertCountEqual(model["properties"][field]["anyOf"], [
                {"type": "string", "format": "uuid"}, {"type": "null"},
            ])

    def test_permissions_and_child_projections(self):
        snapshot = json.loads((Path(__file__).resolve().parents[1] / "docs/agents-openapi.json").read_text())
        schemas = snapshot["components"]["schemas"]
        roles = {"owner", "admin", "member"}
        self.assertEqual(set(schemas["GrantIssue"]["properties"]["role"]["enum"]), {"admin", "member"})
        self.assertEqual(set(schemas["GrantPeriod"]["properties"]["role"]["enum"]), roles)
        for name in ("RoomParent", "RoomCreated"):
            self.assertIn("viewer_role", schemas[name]["required"])
            self.assertEqual(set(schemas[name]["properties"]["viewer_role"]["enum"]), roles)

        sparse = schemas["UnjoinedChild"]["properties"]
        self.assertEqual(set(sparse), {"id", "room_id", "title", "has_access"})
        self.assertIs(sparse["has_access"]["const"], False)
        self.assertIs(schemas["ChildSummary"]["properties"]["has_access"]["const"], True)
        items = schemas["ChildPage"]["properties"]["items"]["items"]
        self.assertEqual(set(_agents_openapi.references(items)), {
            "#/components/schemas/ChildSummary", "#/components/schemas/UnjoinedChild",
        })
        paths = snapshot["paths"]
        participant = paths["/agents/sessions/{room_id}/room/participants"]["post"]
        self.assertEqual(set(_agents_openapi.references(participant["responses"]["200"])), {
            "#/components/schemas/RoomRecord", "#/components/schemas/UnjoinedChild",
        })
        agent = paths["/agents/sessions/{session_id}/room/agents"]["post"]
        for body, required in (
            (agent["requestBody"], {"agent_id"}),
            (agent["responses"]["200"], {"session_id", "agent_id", "member_grant_id", "grant_id"}),
        ):
            ref = body["content"]["application/json"]["schema"]["$ref"]
            self.assertEqual(set(_agents_openapi.resolve(snapshot, ref)["required"]), required)


class SurfaceMerge(unittest.TestCase):
    def merge(self, snapshot, surface, generated=None):
        return _agents_openapi.refresh(
            snapshot, generated if generated is not None else backend(), **surface,
        )

    def replay(self, snapshot, order, generated=None):
        """Merge each surface of `order` into `snapshot`; return the file bytes."""
        for surface in order:
            self.merge(snapshot, surface, generated)
        return _agents_openapi.render(snapshot)

    def test_webhooks_path_selects_only_registration_routes(self):
        self.assertTrue(webhooks_path(WEBHOOK_COLLECTION))
        self.assertTrue(webhooks_path(WEBHOOK_ITEM))
        for excluded in (
            "/agents/deployments/{agent_id}/webhooks/teams",
            "/agents/deployments/{agent_id}/webhooks/telegram",
            "/agents/deployments/{agent_id}/webhooks/telegram/register",
            "/agents/deployments/{agent_id}/webhooks/telegram/revoke",
            "/agents/webhooks/{webhook_id}",
            "/agents/webhooks/teams/{webhook_id}",
            "/agents/webhooks/{webhook_id}/results/{request_id}",
        ):
            with self.subTest(excluded=excluded):
                self.assertFalse(webhooks_path(excluded))

    def test_replays_of_a_stale_snapshot_agree_in_either_order(self):
        settled = self.replay(committed(), ORDERS[0][1:])
        for label, *order in ORDERS:
            with self.subTest(order=label):
                self.assertEqual(self.replay(committed(), order), settled)
        # All surfaces moved to the backend's output; unrelated drift did not.
        paths = dict(backend()["paths"])
        paths[UNOWNED_DRIFT] = committed()["paths"][UNOWNED_DRIFT]
        self.assertEqual(json.loads(settled), {
            **committed(), "paths": paths, "components": backend()["components"],
        })

    def test_the_settled_snapshot_is_a_fixed_point_of_all_surfaces(self):
        snapshot = committed()
        settled = self.replay(snapshot, SURFACES)
        for surface in (*SURFACES, *SURFACES):
            self.merge(snapshot, surface)
            self.assertEqual(_agents_openapi.render(snapshot), settled)

    def test_a_surface_leaves_other_surfaces_and_unowned_paths_as_committed(self):
        for surface, foreigns in (
            (SKILLS, ("RoomOut", "WebhookRegistration")),
            (ROOMS, ("SkillOut", "WebhookRegistration")),
            (WEBHOOKS, ("SkillOut", "RoomOut")),
        ):
            with self.subTest(surface=surface["owned_prefix"]):
                snapshot, reference = committed(), committed()
                owned, _ = self.merge(snapshot, surface)
                self.assertEqual(
                    owned,
                    {path: item for path, item in backend()["paths"].items()
                     if surface["path_filter"](path)},
                )
                # Same paths, same content, same relative order.
                foreign_paths = [path for path in reference["paths"]
                                 if not surface["path_filter"](path)]
                self.assertEqual([path for path in snapshot["paths"] if path not in owned],
                                 foreign_paths)
                for path in foreign_paths:
                    self.assertEqual(snapshot["paths"][path], reference["paths"][path])
                # Other surfaces' components are not re-published either.
                for foreign in foreigns:
                    self.assertEqual(snapshot["components"]["schemas"][foreign],
                                     reference["components"]["schemas"][foreign])

    def test_a_surface_replaces_its_paths_where_they_stood(self):
        snapshot = committed()
        self.merge(snapshot, SKILLS)
        # The changed path keeps its slot and the removed one is dropped;
        # nothing is moved to the end.
        self.assertEqual(list(snapshot["paths"]), [
            "/agents",
            "/agents/skills",
            "/agents/rooms/{room_id}",
            WEBHOOK_COLLECTION,
            UNOWNED_DRIFT,
            "/agents/rooms",
            WEBHOOK_ITEM,
            "/agents/sessions/{session_id}/artifacts",
        ])
        self.merge(snapshot, WEBHOOKS)
        self.assertEqual(list(snapshot["paths"]), [
            "/agents",
            "/agents/skills",
            "/agents/rooms/{room_id}",
            WEBHOOK_COLLECTION,
            UNOWNED_DRIFT,
            "/agents/rooms",
            WEBHOOK_ITEM,
            "/agents/sessions/{session_id}/artifacts",
        ])
        self.merge(snapshot, ROOMS)
        # A new path is appended, after everything that stood.
        self.assertEqual(list(snapshot["paths"])[-1], ROOM_ADDED)

    def test_additions_on_multiple_surfaces_settle_to_equal_documents(self):
        # A path new on multiple surfaces at once is appended by whichever
        # exporter runs first, so the two settled files may order that tail
        # differently. They are equal as documents, and either one satisfies
        # every --check run.
        generated = backend()
        generated["paths"]["/agents/skills/{skill_id}/versions"] = get("SkillVersionOut")
        generated["components"]["schemas"]["SkillVersionOut"] = {"type": "object"}
        documents = []
        for order in ((SKILLS, ROOMS, WEBHOOKS), (WEBHOOKS, ROOMS, SKILLS)):
            snapshot = committed()
            settled = self.replay(snapshot, order, generated)
            for surface in SURFACES:
                self.merge(snapshot, surface, generated)
                self.assertEqual(_agents_openapi.render(snapshot), settled)
            documents.append(json.loads(settled))
        self.assertEqual(documents[0], documents[1])

    def test_owned_components_follow_the_surface_and_shared_drift_fails(self):
        # Owned components changed upstream and were published above; a
        # changed Error, which all surfaces reference, is not theirs to publish.
        for surface in SURFACES:
            with self.subTest(surface=surface["owned_prefix"]):
                generated = backend()
                generated["components"]["schemas"]["Error"] = {
                    "type": "object", "required": ["detail"],
                }
                with self.assertRaisesRegex(
                    ValueError, "^Shared component changed: #/components/schemas/Error$",
                ):
                    self.merge(committed(), surface, generated)


if __name__ == "__main__":
    unittest.main()
