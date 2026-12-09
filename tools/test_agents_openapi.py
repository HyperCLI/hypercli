"""Pure tests for the per-surface OpenAPI merge.

The Agents backend is never imported. Each exporter replays one surface of
main.app.openapi() into the committed docs/agents-openapi.json; here both
surfaces are small synthetic documents, replayed in any order over a stale
committed snapshot.
"""

import json
import unittest

import _agents_openapi


def skills_path(path):
    return path == "/agents/skills" or path.startswith("/agents/skills/")


def rooms_path(path):
    return path == "/agents/rooms" or path.startswith("/agents/rooms/")


SKILLS = {"path_filter": skills_path, "owned_prefix": "Skill", "noun": "skills"}
ROOMS = {"path_filter": rooms_path, "owned_prefix": "Room", "noun": "room"}

ORDERS = (
    ("skills, rooms", SKILLS, ROOMS),
    ("rooms, skills", ROOMS, SKILLS),
    ("skills, rooms, doubled", SKILLS, ROOMS, SKILLS, ROOMS),
    ("rooms, skills, doubled", ROOMS, SKILLS, ROOMS, SKILLS),
)

SKILL_REMOVED = "/agents/skills/{skill_id}"
ROOM_ADDED = "/agents/rooms/{room_id}/members"
# Belongs to neither surface and drifted upstream: not theirs to publish.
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
    """main.app.openapi() today: both surfaces moved, and so did one unowned path."""
    return {
        "openapi": "3.1.0",
        # Document-level fields are not part of either surface.
        "info": {"title": "HyperCLI Agents", "version": "exported"},
        "paths": {
            "/agents": get("Error"),
            "/agents/rooms": get("RoomOut", security=[{"AgentKey": []}]),
            "/agents/rooms/{room_id}": get("RoomOut"),
            ROOM_ADDED: get("RoomMemberOut"),
            "/agents/skills": get("SkillOut", security=[{"AgentKey": []}]),
            UNOWNED_DRIFT: get("Error", summary="drifted upstream"),
            "/agents/sessions/{session_id}/artifacts": get("Error"),
        },
        "components": {
            "schemas": {
                "Error": {"type": "object"},
                "SkillOut": {"type": "object", "properties": {"artifacts": {"type": "array"}}},
                "RoomOut": {"type": "object", "properties": {"budgets": {"type": "array"}}},
                "RoomMemberOut": {"type": "object"},
            },
            "securitySchemes": {"AgentKey": {"type": "http", "scheme": "bearer"}},
        },
    }


def committed():
    """docs/agents-openapi.json as last committed: stale in both surfaces, with
    a path of each surface ahead of, between and behind the other's."""
    return {
        "openapi": "3.1.0",
        "info": {"title": "HyperCLI Agents", "version": "committed"},
        "paths": {
            "/agents": get("Error"),
            "/agents/skills": get("SkillOut"),
            "/agents/rooms/{room_id}": get("RoomOut"),
            SKILL_REMOVED: get("SkillOut"),
            UNOWNED_DRIFT: get("Error"),
            "/agents/rooms": get("RoomOut"),
            "/agents/sessions/{session_id}/artifacts": get("Error"),
        },
        "components": {
            "schemas": {
                "Error": {"type": "object"},
                "SkillOut": {"type": "object"},
                "RoomOut": {"type": "object"},
            },
            "securitySchemes": {"AgentKey": {"type": "http", "scheme": "bearer"}},
        },
    }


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

    def test_replays_of_a_stale_snapshot_agree_in_either_order(self):
        settled = self.replay(committed(), ORDERS[0][1:])
        for label, *order in ORDERS:
            with self.subTest(order=label):
                self.assertEqual(self.replay(committed(), order), settled)
        # Both surfaces moved to the backend's output; unrelated drift did not.
        paths = dict(backend()["paths"])
        paths[UNOWNED_DRIFT] = committed()["paths"][UNOWNED_DRIFT]
        self.assertEqual(json.loads(settled), {
            **committed(), "paths": paths, "components": backend()["components"],
        })

    def test_the_settled_snapshot_is_a_fixed_point_of_both_surfaces(self):
        snapshot = committed()
        settled = self.replay(snapshot, (SKILLS, ROOMS))
        for surface in (SKILLS, ROOMS, SKILLS, ROOMS):
            self.merge(snapshot, surface)
            self.assertEqual(_agents_openapi.render(snapshot), settled)

    def test_a_surface_leaves_the_other_surface_and_unowned_paths_as_committed(self):
        for surface, foreign in ((SKILLS, "RoomOut"), (ROOMS, "SkillOut")):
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
                # The other surface's components are not re-published either.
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
            UNOWNED_DRIFT,
            "/agents/rooms",
            "/agents/sessions/{session_id}/artifacts",
        ])
        self.merge(snapshot, ROOMS)
        # A new path is appended, after everything that stood.
        self.assertEqual(list(snapshot["paths"])[-1], ROOM_ADDED)

    def test_additions_on_both_surfaces_settle_to_equal_documents(self):
        # A path new on both surfaces at once is appended by whichever
        # exporter runs first, so the two settled files may order that tail
        # differently. They are equal as documents, and either one satisfies
        # both --check runs.
        generated = backend()
        generated["paths"]["/agents/skills/{skill_id}/versions"] = get("SkillVersionOut")
        generated["components"]["schemas"]["SkillVersionOut"] = {"type": "object"}
        documents = []
        for order in ((SKILLS, ROOMS), (ROOMS, SKILLS)):
            snapshot = committed()
            settled = self.replay(snapshot, order, generated)
            for surface in (SKILLS, ROOMS):
                self.merge(snapshot, surface, generated)
                self.assertEqual(_agents_openapi.render(snapshot), settled)
            documents.append(json.loads(settled))
        self.assertEqual(documents[0], documents[1])

    def test_owned_components_follow_the_surface_and_shared_drift_fails(self):
        # SkillOut and RoomOut changed upstream and were published above; a
        # changed Error, which both surfaces reference, is not theirs to publish.
        for surface in (SKILLS, ROOMS):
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
