package dev.tea.androidhelper.helper

import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class ElementRefRegistryTest {

    private class FakeHandle(val id: Long) {
        override fun equals(other: Any?): Boolean = other is FakeHandle && other.id == id
        override fun hashCode(): Int = id.hashCode()
    }

    @Test
    fun `ShortRefHash produces deterministic 6-char lowercase base36 and strict format validation`() {
        // Known 64-bit FNV-1a offset basis on empty string = 0xcbf29ce484222325uL
        assertEquals(0xcbf29ce484222325uL, ShortRefHash.fnv1a64(""))
        val refA = ShortRefHash.encode("12:42")
        val refA2 = ShortRefHash.encode("12:42")
        val refB = ShortRefHash.encode("12:43")
        assertEquals(refA, refA2)
        assertNotEquals(refA, refB)
        assertEquals(7, refA.length)
        assertTrue(ShortRefHash.isValidRefFormat(refA))

        for (valid in listOf("@000000", "@7k2mpq", "@a1b2c3d", "@z9y8x7w6")) {
            assertTrue("Expected valid ref $valid", ShortRefHash.isValidRefFormat(valid))
        }
        for (invalid in listOf("", "@", "@e1", "@a1b2c", "@123456789", "@7K2mpq", "7k2mpq", " @7k2mpq", "@7k2_pq")) {
            assertFalse("Expected invalid ref $invalid", ShortRefHash.isValidRefFormat(invalid))
        }
    }

    @Test
    fun `registry reuses ref on equal handle, disposes previous handle, and extends on collision`() {
        val disposed = mutableListOf<FakeHandle>()
        val registry = ElementRefRegistry<FakeHandle>(
            capacity = 4,
            handlesEqual = { a, b -> a == b },
            disposeHandle = { disposed += it },
        )
        val fp = NodeSemanticFingerprint("android.widget.Button", "com.demo:id/ok", "OK", null)

        val h1a = FakeHandle(1001L)
        val ref1 = registry.register(windowId = 7, nodeHashCode = 999, handle = h1a, fingerprint = fp)
        assertEquals(7, ref1.length)
        assertEquals(1, registry.count)

        // Updating same underlying identity with a fresh handle keeps the exact ref and disposes old handle.
        val h1b = FakeHandle(1001L)
        val ref1Again = registry.register(windowId = 7, nodeHashCode = 999, handle = h1b, fingerprint = fp)
        assertEquals(ref1, ref1Again)
        assertEquals(listOf(h1a), disposed)
        assertEquals(1, registry.count)

        // Distinct underlying identity with the exact same (windowId, nodeHashCode) collision -> extends to 7 chars.
        val h2 = FakeHandle(2002L)
        val ref2 = registry.register(windowId = 7, nodeHashCode = 999, handle = h2, fingerprint = fp)
        assertNotEquals(ref1, ref2)
        assertEquals(8, ref2.length) // "@" + 7 base36 chars
        assertTrue(ShortRefHash.isValidRefFormat(ref2))
        assertEquals(2, registry.count)

        // Third distinct handle on same key -> extends to 8 chars.
        val h3 = FakeHandle(3003L)
        val ref3 = registry.register(windowId = 7, nodeHashCode = 999, handle = h3, fingerprint = fp)
        assertEquals(9, ref3.length) // "@" + 8 base36 chars
        assertEquals(3, registry.count)

        // Verify lookup errors: malformed -> INVALID_ARGUMENT, unknown valid -> STALE_ELEMENT.
        try {
            registry.requireEntry("@e1")
            fail("Expected INVALID_ARGUMENT")
        } catch (ex: HelperCommandException) {
            assertEquals(ErrorCode.INVALID_ARGUMENT, ex.code)
        }
        try {
            registry.requireEntry("@zzzzzz")
            fail("Expected STALE_ELEMENT")
        } catch (ex: HelperCommandException) {
            assertEquals(ErrorCode.STALE_ELEMENT, ex.code)
        }

        // Remove and clear dispose remaining handles with zero leaks.
        registry.remove(ref2)
        assertEquals(2, registry.count)
        assertTrue(disposed.contains(h2))

        registry.clear()
        assertEquals(0, registry.count)
        assertTrue(disposed.containsAll(listOf(h1a, h1b, h2, h3)))
    }

    @Test
    fun `registry enforces bounded LRU capacity and disposes oldest handles`() {
        val disposed = mutableListOf<FakeHandle>()
        val registry = ElementRefRegistry<FakeHandle>(
            capacity = 3,
            handlesEqual = { a, b -> a == b },
            disposeHandle = { disposed += it },
        )
        val fp = NodeSemanticFingerprint("android.widget.TextView", null, "Item", null)

        val h1 = FakeHandle(1L)
        val h2 = FakeHandle(2L)
        val h3 = FakeHandle(3L)
        val h4 = FakeHandle(4L)
        val ref1 = registry.register(1, 1, h1, fp)
        val ref2 = registry.register(1, 2, h2, fp)
        val ref3 = registry.register(1, 3, h3, fp)

        // Touch ref1 via requireEntry so ref2 becomes least-recently-used.
        assertEquals(h1, registry.requireEntry(ref1).handle)

        val ref4 = registry.register(1, 4, h4, fp)
        assertEquals(3, registry.count)
        assertEquals(listOf(h2), disposed)
        assertEquals(h1, registry.requireEntry(ref1).handle)
        assertEquals(h3, registry.requireEntry(ref3).handle)
        assertEquals(h4, registry.requireEntry(ref4).handle)

        try {
            registry.requireEntry(ref2)
            fail("Evicted ref2 should throw STALE_ELEMENT")
        } catch (ex: HelperCommandException) {
            assertEquals(ErrorCode.STALE_ELEMENT, ex.code)
        }
    }

    @Test
    fun `checkout atomically clones handle under lock`() {
        val disposed = mutableListOf<FakeHandle>()
        val registry = ElementRefRegistry<FakeHandle>(
            capacity = 4,
            handlesEqual = { a, b -> a.id == b.id },
            disposeHandle = { disposed += it },
        )
        val fp = NodeSemanticFingerprint("android.widget.Button", "com.demo:id/ok", "OK", null)
        val orig = FakeHandle(42L)
        val ref = registry.register(windowId = 1, nodeHashCode = 7, handle = orig, fingerprint = fp)
        val checkedOut = registry.checkout(ref) { h -> FakeHandle(h.id) }
        assertEquals(42L, checkedOut.handle.id)
        assertTrue(checkedOut.handle !== orig)
        registry.remove(ref)
        assertEquals(listOf(orig), disposed)
        assertEquals(42L, checkedOut.handle.id)
    }

    @Test
    fun `NodeSemanticFingerprint enforces S1a strict symmetric equality with OS editable exemption`() {
        val base = NodeSemanticFingerprint("android.widget.TextView", "com.demo:id/title", "Alice", null)

        // Identical -> safe
        assertFalse(NodeSemanticFingerprint.hasMutatedIdentity(base, base.copy()))

        // NFC + whitespace normalization -> safe
        val nfcA = NodeSemanticFingerprint("android.widget.TextView", null, "cafe\u0301  item", null)
        val nfcB = NodeSemanticFingerprint("android.widget.TextView", null, "caf\u00e9 item", null)
        assertFalse(NodeSemanticFingerprint.hasMutatedIdentity(nfcA, nfcB))

        // Class, editable, resourceId, label, and text symmetric mismatches -> reused!
        assertTrue(NodeSemanticFingerprint.hasMutatedIdentity(base, base.copy(className = "android.widget.Button")))
        assertTrue(NodeSemanticFingerprint.hasMutatedIdentity(base, base.copy(editable = true)))
        assertTrue(NodeSemanticFingerprint.hasMutatedIdentity(base, base.copy(resourceId = "com.demo:id/subtitle")))
        assertTrue(NodeSemanticFingerprint.hasMutatedIdentity(base, base.copy(resourceId = null)))
        assertTrue(NodeSemanticFingerprint.hasMutatedIdentity(base, base.copy(text = "Bob")))
        assertTrue(NodeSemanticFingerprint.hasMutatedIdentity(base, base.copy(text = "")))
        assertTrue(NodeSemanticFingerprint.hasMutatedIdentity(base.copy(text = ""), base))
        assertTrue(NodeSemanticFingerprint.hasMutatedIdentity(base, base.copy(label = "Other")))

        // Zero regex exceptions: numeric, symbol, and counter transitions are strictly rejected on non-editable nodes.
        val nonEditableCases = listOf(
            "01:23" to "01:22",
            "59fps" to "60fps",
            "10" to "0",
            "-" to "+",
            "2025-01-01" to "100%",
            "ID:177433" to "ID:165121",
        )
        for ((before, after) in nonEditableCases) {
            val a = NodeSemanticFingerprint("android.widget.TextView", "com.demo:id/cell", before, null)
            val b = a.copy(text = after)
            assertTrue("Expected mutation for $before -> $after", NodeSemanticFingerprint.hasMutatedIdentity(a, b))
        }

        // Editable input (OS isEditable=true) exempts text while still validating class, id, label, editable.
        val input = NodeSemanticFingerprint(
            className = "android.widget.EditText",
            resourceId = "com.demo:id/search",
            text = "Search",
            label = "Search field",
            editable = true,
        )
        assertFalse(NodeSemanticFingerprint.hasMutatedIdentity(input, input.copy(text = "Typed query")))
        assertFalse(NodeSemanticFingerprint.hasMutatedIdentity(input, input.copy(text = "")))
        assertTrue(NodeSemanticFingerprint.hasMutatedIdentity(input, input.copy(label = "Other field")))
        assertTrue(NodeSemanticFingerprint.hasMutatedIdentity(input, input.copy(resourceId = "com.demo:id/other")))
        assertTrue(NodeSemanticFingerprint.hasMutatedIdentity(input, input.copy(className = "android.widget.TextView")))
        assertTrue(NodeSemanticFingerprint.hasMutatedIdentity(input, input.copy(editable = false)))
    }

    @Test
    fun `disjoint anonymous shell bounds guard catches recycled containers without blocking named or editable nodes`() {
        val rightCard = BoundsBox(786, 811, 1157, 991)
        val middleCard = BoundsBox(416, 811, 786, 991)
        val leftCard = BoundsBox(45, 811, 416, 991)

        // BoundsBox.intersects uses strict half-open intervals (adjacent grid cells are disjoint).
        assertTrue(rightCard.intersects(rightCard))
        assertTrue(rightCard.intersects(BoundsBox(760, 830, 1130, 1010)))
        assertTrue(rightCard.intersects(BoundsBox(1156, 990, 1200, 1020)))
        assertFalse(leftCard.intersects(middleCard))
        assertFalse(rightCard.intersects(leftCard))
        assertFalse(rightCard.intersects(BoundsBox.EMPTY))

        val anonCell = NodeSemanticFingerprint(
            className = "android.view.ViewGroup",
            resourceId = null,
            text = null,
            label = null,
            editable = false,
            bounds = rightCard,
        )
        assertTrue(anonCell.isAnonymousShell)
        assertFalse(NodeSemanticFingerprint.hasDisjointAnonymousBounds(anonCell, rightCard))
        assertFalse(NodeSemanticFingerprint.hasDisjointAnonymousBounds(anonCell, BoundsBox(760, 830, 1130, 1010)))
        assertFalse(NodeSemanticFingerprint.hasDisjointAnonymousBounds(anonCell, BoundsBox.EMPTY))
        assertFalse(NodeSemanticFingerprint.hasDisjointAnonymousBounds(anonCell, null))
        assertTrue(NodeSemanticFingerprint.hasDisjointAnonymousBounds(anonCell, middleCard))
        assertTrue(NodeSemanticFingerprint.hasDisjointAnonymousBounds(anonCell, leftCard))

        // Without snapshot bounds, guard does not fire.
        assertFalse(NodeSemanticFingerprint.hasDisjointAnonymousBounds(anonCell.copy(bounds = null), leftCard))

        // Named controls (id, text, or label) and editable inputs are exempt even when completely relocated.
        val exempt = listOf(
            anonCell.copy(resourceId = "com.demo:id/card"),
            anonCell.copy(text = "Bag"),
            anonCell.copy(label = "Open bag"),
            anonCell.copy(className = "android.widget.EditText", editable = true),
        )
        for (fp in exempt) {
            assertFalse("Expected exempt: $fp", fp.isAnonymousShell)
            assertFalse("Expected disjoint guard off: $fp", NodeSemanticFingerprint.hasDisjointAnonymousBounds(fp, leftCard))
        }
    }
}
