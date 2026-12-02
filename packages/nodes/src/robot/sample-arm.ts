// The sample arm the robot kind ships: its default description, read with no network.
export const SAMPLE_ARM_URDF = `<?xml version="1.0"?>
<!--
  Pascal's sample robot: a small arm on a turntable, written for this repository from
  primitives only (boxes, cylinders, spheres), so it needs no mesh, no network and no
  third-party licence. URDF frames: x forward, y left, z up, metres and radians.
  The default embodiment of the robot node kind ships this description.
-->
<robot name="pascal_sample_arm">
  <material name="graphite">
    <color rgba="0.22 0.24 0.27 1"/>
  </material>
  <material name="signal">
    <color rgba="0.96 0.55 0.16 1"/>
  </material>
  <material name="steel">
    <color rgba="0.72 0.74 0.77 1"/>
  </material>

  <link name="base_link">
    <visual>
      <origin xyz="0 0 0.1" rpy="0 0 0"/>
      <geometry>
        <box size="0.4 0.4 0.2"/>
      </geometry>
      <material name="graphite"/>
    </visual>
  </link>

  <joint name="base_yaw" type="revolute">
    <parent link="base_link"/>
    <child link="turret"/>
    <origin xyz="0 0 0.2" rpy="0 0 0"/>
    <axis xyz="0 0 1"/>
    <limit lower="-2.9" upper="2.9" effort="20" velocity="1.5"/>
  </joint>

  <link name="turret">
    <visual>
      <origin xyz="0 0 0.05" rpy="0 0 0"/>
      <geometry>
        <cylinder radius="0.1" length="0.1"/>
      </geometry>
      <material name="steel"/>
    </visual>
  </link>

  <joint name="mast_lift" type="prismatic">
    <parent link="turret"/>
    <child link="mast"/>
    <origin xyz="0 0 0.1" rpy="0 0 0"/>
    <axis xyz="0 0 1"/>
    <limit lower="0" upper="0.3" effort="50" velocity="0.2"/>
  </joint>

  <link name="mast">
    <visual>
      <origin xyz="0 0 0.15" rpy="0 0 0"/>
      <geometry>
        <box size="0.08 0.08 0.3"/>
      </geometry>
      <material name="steel"/>
    </visual>
  </link>

  <joint name="shoulder" type="revolute">
    <parent link="mast"/>
    <child link="upper_arm"/>
    <origin xyz="0 0 0.3" rpy="0 0 0"/>
    <axis xyz="0 1 0"/>
    <limit lower="-1.6" upper="1.6" effort="15" velocity="1.2"/>
  </joint>

  <link name="upper_arm">
    <visual>
      <origin xyz="0 0 0.2" rpy="0 0 0"/>
      <geometry>
        <box size="0.06 0.06 0.4"/>
      </geometry>
      <material name="signal"/>
    </visual>
  </link>

  <joint name="elbow" type="revolute">
    <parent link="upper_arm"/>
    <child link="forearm"/>
    <origin xyz="0 0 0.4" rpy="0 0 0"/>
    <axis xyz="0 1 0"/>
    <limit lower="-2.4" upper="2.4" effort="10" velocity="1.5"/>
  </joint>

  <link name="forearm">
    <visual>
      <origin xyz="0 0 0.15" rpy="0 0 0"/>
      <geometry>
        <box size="0.05 0.05 0.3"/>
      </geometry>
      <material name="signal"/>
    </visual>
  </link>

  <joint name="wrist_roll" type="continuous">
    <parent link="forearm"/>
    <child link="wrist"/>
    <origin xyz="0 0 0.3" rpy="0 0 0"/>
    <axis xyz="0 0 1"/>
    <limit effort="5" velocity="3"/>
  </joint>

  <link name="wrist">
    <visual>
      <origin xyz="0 0 0.02" rpy="0 0 0"/>
      <geometry>
        <cylinder radius="0.03" length="0.04"/>
      </geometry>
      <material name="graphite"/>
    </visual>
  </link>

  <joint name="tool_mount" type="fixed">
    <parent link="wrist"/>
    <child link="tool"/>
    <origin xyz="0 0 0.06" rpy="1.5707963267948966 0 1.5707963267948966"/>
  </joint>

  <link name="tool">
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <sphere radius="0.025"/>
      </geometry>
      <material name="signal"/>
    </visual>
  </link>
</robot>
`
